'use strict';

/*
 * Fast checks before a sync, so a stopped Docker or a read-only endpoint is reported in seconds,
 * before minutes of pulling, instead of failing at the push:
 *
 *   - the local endpoint exists in .sitecore/user.json and allows writes (SCS refuses to push
 *     to an endpoint connected without --allow-write true)
 *   - the local CM answers over HTTPS with a trusted certificate
 *   - when it doesn't: is Docker installed, running, and is a CM container up?
 *
 * Also used as the "is it still alive?" probe while a long CLI run prints nothing.
 */
const { resolveEndpoint, isLocalHost } = require('./project');
const { execCapture } = require('./doctor');

const CM_IMAGE = /(sitecore-)?(xmcloud|sitecoreai)[\w.-]*-cm\b|[/_-]cm:/i;
const CM_NAME = /(^|[-_])cm([-_]\d+)?$/i;

const baseUrl = (host) => (/^https?:\/\//i.test(host) ? host : `https://${host}`).replace(/\/+$/, '');

/** Any HTTP answer from the host counts as reachable. Returns { ok, status, cert, error }. */
async function probeHost(host, fetchImpl = fetch, timeoutMs = 10000) {
  try {
    const res = await fetchImpl(`${baseUrl(host)}/healthz/live`, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
    return { ok: res.status < 500, status: res.status };
  } catch (e) {
    const cert = e.code === 'LOCAL_CERT_UNTRUSTED' || /certificate|CERT_|SELF_SIGNED/i.test(`${e.code} ${e.message} ${e.cause && e.cause.code}`);
    return { ok: false, cert, error: (e.cause && e.cause.code) || (e.name === 'TimeoutError' ? 'no answer' : e.message) };
  }
}

/** Why the local CM doesn't answer, from Docker's point of view. */
async function dockerReason(exec) {
  const ps = await exec('docker', ['ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}'], { timeoutMs: 10000 });
  if (ps.missing) return { message: 'Docker is not installed, or "docker" is not on the PATH.', fix: 'Install Docker Desktop (Windows containers), then start your containers with ./up.ps1.' };
  if (ps.code !== 0) return { message: 'Docker is not running.', fix: 'Start Docker Desktop, wait until it says it is running, then start your containers with ./up.ps1.' };
  const rows = ps.stdout.split(/\r?\n/).filter(Boolean).map((l) => { const [name, image, status] = l.split('\t'); return { name, image, status }; });
  const cm = rows.find((r) => CM_IMAGE.test(r.image || '')) || rows.find((r) => CM_NAME.test(r.name || ''));
  if (!cm) return { message: 'Docker is running, but your Sitecore containers are not.', fix: 'Start them with ./up.ps1 (or "docker compose up -d") in the project folder and wait until the CM is healthy.' };
  if (/starting|unhealthy|restarting/i.test(cm.status || '')) return { message: `The CM container is ${/unhealthy/i.test(cm.status) ? 'unhealthy' : 'still starting'} (${cm.status}).`, fix: 'Wait until it is healthy ("docker ps"), then try again. If it stays unhealthy, check "docker compose logs cm".' };
  return { message: `The CM container is running (${cm.status}), but the CM doesn't answer.`, fix: 'Check that Traefik is running too, and that https://xmcloudcm.localhost/sitecore opens in a browser.' };
}

/**
 * Returns [] when the local CM is ready to receive a push, otherwise problems
 * [{ id, message, fix }]. Only for local targets; cloud targets return [].
 */
async function preflightLocal({ project, target, fetchLocal = fetch, exec = execCapture, timeoutMs = 10000 }) {
  const ep = target && resolveEndpoint(project.userJson, target);
  if (!ep || !ep.host) return [{ id: 'endpoint', message: `There is no "${target || 'local'}" endpoint in .sitecore/user.json.`, fix: 'In the project folder run: dotnet sitecore connect --ref xmcloud --cm https://xmcloudcm.localhost --allow-write true -n local' }];
  if (!isLocalHost(ep.host)) return [];
  const problems = [];
  if (ep.allowWrite !== true && String(ep.allowWrite).toLowerCase() !== 'true') {
    problems.push({ id: 'allow-write', message: `The "${target}" endpoint doesn't allow writes, so the Sitecore CLI will refuse to push to it.`, fix: `In the project folder run: dotnet sitecore connect --ref xmcloud --cm ${baseUrl(ep.host)} --allow-write true -n ${target}` });
  }
  const p = await probeHost(ep.host, fetchLocal, timeoutMs);
  if (p.ok) return problems;
  if (p.cert) {
    problems.push({ id: 'certificate', message: `${baseUrl(ep.host)} uses a certificate this computer doesn't trust.`, fix: 'Run "mkcert -install" once. In VS Code you can also point the "devsync.localCaCertificate" setting at mkcert\'s rootCA.pem.' });
  } else if (p.status >= 500) {
    problems.push({ id: 'cm-starting', message: `Your local CM answers with HTTP ${p.status}. It is probably still starting.`, fix: 'Wait a minute and try again. If it stays like this, check "docker compose logs cm".' });
  } else {
    const why = await dockerReason(exec);
    problems.push({ id: 'cm-down', message: `Your local CM (${baseUrl(ep.host)}) is not answering. ${why.message}`, fix: why.fix });
  }
  return problems;
}

/** One error for the UI/CLI from preflight problems. */
function preflightError(problems) {
  const e = new Error(problems.map((p) => `${p.message}${p.fix ? ` ${p.fix}` : ''}`).join(' '));
  e.code = 'PREFLIGHT';
  e.problems = problems;
  e.hint = problems.map((p) => p.fix).filter(Boolean).join(' ');
  return e;
}

module.exports = { preflightLocal, preflightError, probeHost, dockerReason };
