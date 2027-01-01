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

/**
 * Any HTTP answer from the host counts as reachable (ok). `ready` is stricter: the CM itself
 * answered. Locally a 404 comes from the proxy (Traefik) when it has no healthy CM to route to.
 * Returns { ok, ready, status, cert, error }.
 */
async function probeHost(host, fetchImpl = fetch, timeoutMs = 10000) {
  try {
    const res = await fetchImpl(`${baseUrl(host)}/healthz/live`, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { ok: res.status < 500, ready: res.status < 400, status: res.status };
  } catch (e) {
    const cert =
      e.code === 'LOCAL_CERT_UNTRUSTED' ||
      /certificate|CERT_|SELF_SIGNED/i.test(`${e.code} ${e.message} ${e.cause && e.cause.code}`);
    return {
      ok: false,
      cert,
      error: (e.cause && e.cause.code) || (e.name === 'TimeoutError' ? 'no answer' : e.message),
    };
  }
}

/*
 * Every problem is short and actionable:
 *   title  what's wrong, a few words ("Docker isn't running")
 *   fix    what to do, one short sentence
 *   cmd    a command to copy, when there is one
 *   detail the longer explanation, for the log and tooltips
 * `message` (title + fix) is what the CLI and the MCP server print.
 */
const problem = (id, title, fix, extra = {}) => ({ id, title, fix, message: `${title}. ${fix}`, ...extra });

/** Why the local CM doesn't answer, from Docker's point of view. */
async function dockerReason(exec, host) {
  const ps = await exec('docker', ['ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}'], { timeoutMs: 10000 });
  const detail = `${host} did not answer.`;
  if (ps.missing)
    return problem(
      'docker-missing',
      "Docker isn't installed",
      'Install Docker Desktop with Windows containers, then restart DevSync.',
      { detail },
    );
  if (ps.code !== 0)
    return problem('docker-down', "Docker isn't running", 'Start Docker Desktop, then start your containers.', {
      cmd: '.\\up.ps1',
      detail,
    });
  const rows = ps.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [name, image, status] = l.split('\t');
      return { name, image, status };
    });
  const cm = rows.find((r) => CM_IMAGE.test(r.image || '')) || rows.find((r) => CM_NAME.test(r.name || ''));
  if (!cm)
    return problem('containers-down', "Your containers aren't running", 'Start them in the project folder.', {
      cmd: '.\\up.ps1',
      detail,
    });
  if (/unhealthy/i.test(cm.status || ''))
    return problem('cm-unhealthy', 'Local CM is unhealthy', 'Check its log, then restart the containers.', {
      cmd: 'docker compose logs cm',
      detail: `${cm.name}: ${cm.status}`,
    });
  if (/starting|restarting/i.test(cm.status || ''))
    return problem('cm-starting', 'Local CM is still starting', 'Wait a minute. DevSync checks again by itself.', {
      detail: `${cm.name}: ${cm.status}`,
    });
  return problem(
    'cm-down',
    "Local CM isn't answering",
    'Check that Traefik is running and the CM opens in a browser.',
    { detail: `${cm.name} is ${cm.status}, but ${host} did not answer.` },
  );
}

// The Sitecore CLI runs (dotnet tool restore done)? Checked once per project per session.
const cliOk = new Set();
async function checkCliRuns(root, dotnet) {
  if (cliOk.has(root)) return null;
  const { runCli } = require('./workspace');
  const out = [];
  try {
    await runCli(['sitecore', '--version'], { cwd: root, dotnet, idleMs: 60000, onLine: (l) => out.push(l) });
    cliOk.add(root);
    return null;
  } catch (e) {
    const text = `${out.join(' ')} ${e.message}`;
    const noDotnet = /ENOENT|not recognized|command not found/i.test(text) && !/sitecore/i.test(out.join(' '));
    return noDotnet
      ? problem('dotnet', '.NET SDK not found', 'Install the .NET SDK, then restart DevSync.', { detail: text.trim() })
      : problem('cli', 'Sitecore CLI not ready', 'Restore the tools in the project folder.', {
          cmd: 'dotnet tool restore',
          detail: text.trim(),
        });
  }
}

/**
 * Returns [] when the local CM is ready to receive a push, otherwise problems
 * [{ id, title, fix, cmd?, detail?, message }]. Only for local targets; cloud targets return [].
 */
async function preflightLocal({
  project,
  target,
  fetchLocal = fetch,
  exec = execCapture,
  timeoutMs = 10000,
  checkCli = false,
  dotnet,
}) {
  if (checkCli) {
    const c = await checkCliRuns(project.root, dotnet);
    if (c) return [c];
  }
  const ep = target && resolveEndpoint(project.userJson, target);
  const connectCmd = (host, name) => `dotnet sitecore connect --ref xmcloud --cm ${host} --allow-write true -n ${name}`;
  if (!ep || !ep.host)
    return [
      problem('endpoint', 'No local CM endpoint', 'Connect your local CM in the project folder.', {
        cmd: connectCmd('https://xmcloudcm.localhost', target || 'local'),
      }),
    ];
  if (!isLocalHost(ep.host)) return [];
  const problems = [];
  if (ep.allowWrite !== true && String(ep.allowWrite).toLowerCase() !== 'true') {
    problems.push(
      problem('allow-write', 'Local endpoint is read-only', 'Reconnect it with write access.', {
        cmd: connectCmd(baseUrl(ep.host), target),
        detail: `"${target}" in .sitecore/user.json has no allowWrite, so the Sitecore CLI refuses to push to it.`,
      }),
    );
  }
  const p = await probeHost(ep.host, fetchLocal, timeoutMs);
  if (p.ready) return problems;
  if (p.status === 404) {
    problems.push(
      problem(
        'cm-no-route',
        "Local CM isn't up yet",
        'Its container is starting or unhealthy. DevSync checks again by itself.',
        { detail: `${baseUrl(ep.host)} answers 404 from the proxy (Traefik): no healthy CM to route to.` },
      ),
    );
    return problems;
  }
  if (p.cert)
    problems.push(
      problem('certificate', 'Local certificate not trusted', 'Trust the mkcert certificate, then check again.', {
        cmd: 'mkcert -install',
        detail: `${baseUrl(ep.host)} uses a certificate this computer doesn't trust. In VS Code, the "devsync.localCaCertificate" setting can point at rootCA.pem.`,
      }),
    );
  else if (p.status >= 500)
    problems.push(
      problem('cm-starting', 'Local CM is still starting', 'Wait a minute. DevSync checks again by itself.', {
        detail: `${baseUrl(ep.host)} answers with HTTP ${p.status}.`,
      }),
    );
  else problems.push(await dockerReason(exec, baseUrl(ep.host)));
  return problems;
}

/** One error for the UI/CLI from preflight problems. */
function preflightError(problems) {
  const text = (p) => {
    const m = p.message || `${p.title}. ${p.fix || ''}`;
    return `${m}${p.fix && !m.includes(p.fix) ? ` ${p.fix}` : ''}${p.cmd ? ` (${p.cmd})` : ''}`.trim();
  };
  const e = new Error(problems.map(text).join(' '));
  e.code = 'PREFLIGHT';
  e.problems = problems;
  e.hint = problems
    .map((p) => p.fix)
    .filter(Boolean)
    .join(' ');
  return e;
}

module.exports = { preflightLocal, preflightError, probeHost, dockerReason };
