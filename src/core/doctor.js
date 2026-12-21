'use strict';

const { loginCommand, logoutCommand, rememberForm } = require('./cliForm');
const { tokenOrg, orgMismatch, hostOrgKey } = require('./orgs');

/*
 * "Check setup": everything a sync depends on, checked in one go, each with a plain fix.
 *
 *   project     sitecore.json, .sitecore/user.json, the dotnet tool manifest
 *   cli         the Sitecore CLI runs, and its version
 *   plugins     the Serialization and XM Cloud plugins are installed
 *   login       the "dotnet sitecore cloud login" session is still valid
 *   docker      Docker answers and a CM container is running
 *   local-cm    the local CM answers over HTTPS with a trusted certificate, and its Authoring API works
 *   base-image  how old the Sitecore CM base image on this machine is. Cloud environments get the
 *               newest base image on every deployment, so an old local image can behave differently.
 *
 * Every external call goes through injectable functions (exec, cli, fetchLocal, localClient),
 * so the checks are testable without Docker, dotnet or a CM.
 */
const { execFile } = require('child_process');
const { runCli } = require('./workspace');
const { cliSessionProvider } = require('./auth');
const { resolveEndpoint, isLocalHost } = require('./project');

const STALE_DAYS = 30;
const CM_IMAGE = /(sitecore-)?(xmcloud|sitecoreai)[\w.-]*-cm\b|[/_-]cm:/i;
const CM_NAME = /(^|[-_])cm([-_]\d+)?$/i;

/** Run a program and capture its output. Never throws: missing programs come back as { missing }. */
function execCapture(cmd, args, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        missing: !!(err && err.code === 'ENOENT'),
        timedOut: !!(err && err.killed),
        stdout: String(stdout || ''), stderr: String(stderr || ''),
      });
    });
  });
}

/** Sitecore CLI output as one string; throws with the output on failure. */
async function cliCapture(args, { cwd, dotnet }) {
  const lines = [];
  await runCli(args, { cwd, dotnet, idleMs: 60000, onLine: (l, kind) => { if (kind !== 'cmd') lines.push(l); } })
    .catch((e) => { e.output = lines.join('\n'); throw e; });
  return lines.join('\n');
}

const result = (id, label, status, detail, fix = '') => ({ id, label, status, detail, fix });

function checkProject(project) {
  const missing = [];
  if (!project.hasUserJson) missing.push('.sitecore/user.json');
  if (!project.hasToolManifest) missing.push('.config/dotnet-tools.json');
  if (!missing.length) return result('project', 'Project', 'ok', `${project.root}`);
  return result('project', 'Project', missing.includes('.sitecore/user.json') ? 'fail' : 'warn',
    `Missing ${missing.join(' and ')}.`,
    missing.includes('.sitecore/user.json')
      ? `In the project folder run "${loginCommand(project.root)}", then connect an environment.`
      : 'Run "dotnet tool restore" in the project folder.');
}

async function checkCli(cli, root) {
  let out;
  try { out = await cli(['sitecore', '--version']); } catch (e) {
    return [result('cli', 'Sitecore CLI', 'fail', `The Sitecore CLI didn't run (${firstLine(e.output || e.message)}).`, 'Run "dotnet tool restore" in the project folder. Install the .NET SDK if "dotnet" itself is missing.'),
      result('plugins', 'CLI plugins', 'skip', 'Skipped: the Sitecore CLI is not available.')];
  }
  const version = (/(\d+\.\d+\.\d+)/.exec(out) || [])[1] || 'unknown';
  const major = parseInt(version, 10);
  // Newer CLI releases dropped the "cloud" keyword (dotnet sitecore login). Find out which this is.
  let form = '';
  try { await cli(['sitecore', 'cloud', '--help']); form = 'cloud'; rememberForm(root, 'cloud'); } catch (e) {
    if (/Unrecognized command or argument|is not a (valid|recognized) command|Unknown command/i.test(`${e.output || ''} ${e.message}`)) { form = 'plain'; rememberForm(root, 'plain'); }
  }
  const formNote = form === 'plain' ? ' · commands without "cloud" (dotnet sitecore login)' : form === 'cloud' ? ' · "cloud" commands (dotnet sitecore cloud login)' : '';
  const cliCheck = major && major < 6
    ? result('cli', 'Sitecore CLI', 'warn', `Version ${version}${formNote}. SitecoreAI tooling expects version 6 or later.`, 'Run "dotnet tool update sitecore.cli", then "dotnet sitecore plugin init --overwrite".')
    : result('cli', 'Sitecore CLI', 'ok', `Version ${version}${formNote}`);
  let plugins;
  try { plugins = await cli(['sitecore', 'plugin', 'list']); } catch (e) {
    return [cliCheck, result('plugins', 'CLI plugins', 'warn', `Couldn't list plugins (${firstLine(e.output || e.message)}).`, 'Run "dotnet sitecore plugin list" in the project folder to see what is wrong.')];
  }
  const need = [['Serialization', /Extensibility\.Serialization/i], ['XM Cloud', /Extensibility\.(XMCloud|SitecoreAI)/i]].filter(([, re]) => !re.test(plugins)).map(([n]) => n);
  return [cliCheck, need.length
    ? result('plugins', 'CLI plugins', 'fail', `Missing the ${need.join(' and ')} plugin.`, `Run ${need.map((n) => `"dotnet sitecore plugin add -n Sitecore.DevEx.Extensibility.${n === 'XM Cloud' ? 'XMCloud' : n}"`).join(' and ')}.`)
    : result('plugins', 'CLI plugins', 'ok', 'Serialization and XM Cloud plugins installed')];
}

async function checkLogin(project, source, fetchImpl) {
  const cloud = project.endpoints.filter((e) => e.kind === 'cloud');
  const name = (source && cloud.find((e) => e.name === source)) ? source : (cloud[0] && cloud[0].name);
  if (!name) return result('login', 'Cloud login', 'warn', 'No cloud environment is connected in .sitecore/user.json.', 'Open the connection settings and use "Add cloud environment".');
  try {
    const ep = resolveEndpoint(project.userJson, name);
    const org = tokenOrg(await cliSessionProvider({ endpoint: ep, fetchImpl }).getToken());
    const orgText = org.name ? ` to "${org.name}"` : '';
    // The login is for one organization. An environment of another one connects, but shows no content.
    if (orgMismatch(ep.host, { org }) === true) {
      return result('login', 'Cloud login', 'warn', `Signed in${orgText}, but "${name}" (${hostOrgKey(ep.host)}…) looks like it belongs to a different organization. It will show no sites.`,
        `Run "${logoutCommand(project.root)}", then "${loginCommand(project.root)}" and pick the organization that owns "${name}" in the browser.`);
    }
    return result('login', 'Cloud login', 'ok', `Signed in${orgText} (checked with "${name}")`);
  } catch (e) {
    return result('login', 'Cloud login', 'fail', e.message, `In the project folder run "${loginCommand(project.root)}", then reconnect.`);
  }
}

/** Docker, the running CM container, and the CM base image age. */
async function checkDocker(exec, now) {
  const ps = await exec('docker', ['ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}']);
  if (ps.missing) {
    return [result('docker', 'Docker', 'fail', 'Docker is not installed, or "docker" is not on the PATH.', 'Install Docker Desktop (Windows containers) and restart DevSync.'),
      result('base-image', 'CM base image', 'skip', 'Skipped: Docker is not available.')];
  }
  if (ps.code !== 0) {
    const why = firstLine(ps.stderr || ps.stdout) || 'no answer';
    return [result('docker', 'Docker', 'fail', `Docker is not running (${why}).`, 'Start Docker Desktop, switch it to Windows containers, then start your containers with ./up.ps1.'),
      result('base-image', 'CM base image', 'skip', 'Skipped: Docker is not running.')];
  }
  const rows = ps.stdout.split(/\r?\n/).filter(Boolean).map((l) => { const [name, image, status] = l.split('\t'); return { name, image, status }; });
  const cm = rows.find((r) => CM_IMAGE.test(r.image || '')) || rows.find((r) => CM_NAME.test(r.name || ''));
  const docker = cm
    ? result('docker', 'Docker', 'ok', `CM container "${cm.name}" is running (${cm.status})`)
    : result('docker', 'Docker', 'fail', rows.length ? `Docker is running, but no CM container is (${rows.length} other container(s)).` : 'Docker is running, but no containers are.', 'Start your local environment with ./up.ps1 (or "docker compose up -d") in the project folder.');
  return [docker, await checkBaseImage(exec, cm, now)];
}

async function checkBaseImage(exec, cm, now) {
  // The newest Sitecore CM base image pulled to this machine. A project image (built FROM it)
  // can't tell its base age reliably, so the base images themselves are what we date.
  const list = await exec('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}']);
  const bases = list.code === 0
    ? list.stdout.split(/\r?\n/).filter(Boolean).map((l) => { const [ref, created] = l.split('\t'); return { ref, created: parseDockerDate(created) }; })
      .filter((b) => /scr\.sitecore\.com\//i.test(b.ref) && /(xmcloud|sitecoreai)[\w.-]*-cm:/i.test(b.ref) && b.created)
    : [];
  let pick = bases.sort((a, b) => b.created - a.created)[0];
  if (!pick && cm && cm.image) {
    const ins = await exec('docker', ['image', 'inspect', '--format', '{{.Created}}', cm.image]);
    const created = ins.code === 0 ? parseDockerDate(ins.stdout.trim()) : null;
    if (created) pick = { ref: cm.image, created };
  }
  if (!pick) return result('base-image', 'CM base image', 'skip', 'No Sitecore CM base image found on this machine.');
  const days = Math.floor((now - pick.created) / 86400000);
  const tag = pick.ref.split(':').pop();
  if (days <= STALE_DAYS) return result('base-image', 'CM base image', 'ok', `${pick.ref} · ${days} day(s) old`);
  return result('base-image', 'CM base image', 'warn',
    `${pick.ref} is ${days} days old (tag ${tag}). Cloud environments get the newest base image on every deployment, so your local CM can behave differently from the cloud.`,
    'Pull the newest images and restart: run ./up.ps1 (it fetches the latest base image), or "docker compose pull" then "docker compose up -d".');
}

async function checkLocalCm(project, target, fetchLocal, localClient) {
  const ep = target && resolveEndpoint(project.userJson, target);
  if (!ep || !ep.host) return result('local-cm', 'Local CM', 'fail', 'No local CM endpoint in .sitecore/user.json.', 'Run "dotnet sitecore connect --ref xmcloud --cm https://xmcloudcm.localhost --allow-write true -n local" in the project folder.');
  if (!isLocalHost(ep.host)) return result('local-cm', 'Local CM', 'skip', `"${target}" is a cloud environment, not a local CM.`);
  const base = /^https?:\/\//i.test(ep.host) ? ep.host.replace(/\/+$/, '') : `https://${ep.host}`;
  let res;
  try { res = await fetchLocal(`${base}/healthz/live`, { method: 'GET', signal: AbortSignal.timeout(15000) }); } catch (e) {
    const cert = e.code === 'LOCAL_CERT_UNTRUSTED' || /certificate|CERT_|SELF_SIGNED/i.test(`${e.code} ${e.message} ${e.cause && e.cause.code}`);
    return cert
      ? result('local-cm', 'Local CM', 'fail', `${base} uses a certificate this computer doesn't trust.`, 'Run "mkcert -install" once (the local containers use mkcert certificates). In VS Code you can also point the "devsync.localCaCertificate" setting at the rootCA.pem file.')
      : result('local-cm', 'Local CM', 'fail', `${base} did not answer (${(e.cause && e.cause.code) || e.message}).`, 'Start the containers with ./up.ps1 and wait until the CM is healthy, then check again.');
  }
  if (res.status >= 500) return result('local-cm', 'Local CM', 'warn', `${base} answers with HTTP ${res.status}. It may still be starting.`, 'Wait a minute and check again. If it stays like this, look at the CM container log ("docker compose logs cm").');
  if (!localClient) return result('local-cm', 'Local CM', 'ok', `${base} answers`);
  try {
    const sites = await localClient.listSites();
    return result('local-cm', 'Local CM', 'ok', `${base} answers · Authoring API works (${sites.length} site(s))`);
  } catch (e) {
    return result('local-cm', 'Local CM', 'warn', `${base} answers, but its Authoring API failed: ${firstLine(e.message)}`, `Make sure you are logged in ("${loginCommand(project.root)}") and the local endpoint was connected with --allow-write true.`);
  }
}

/**
 * Run every check. onCheck(result) is called as each one finishes, so a UI can fill in live.
 * Returns { checks, summary: { ok, warn, fail, skip }, healthy }.
 */
async function runHealthCheck({ project, source, target, dotnet, fetchLocal = fetch, fetchImpl = fetch, localClient = null, exec = execCapture, cli, now = Date.now(), onCheck = () => {} }) {
  const cliRun = cli || ((args) => cliCapture(args, { cwd: project.root, dotnet }));
  const checks = [];
  const add = (list) => { for (const c of [].concat(list)) { checks.push(c); onCheck(c); } };
  add(checkProject(project));
  await Promise.all([
    checkCli(cliRun, project.root).then(add),
    checkLogin(project, source, fetchImpl).then(add),
    checkDocker(exec, now).then(add),
    checkLocalCm(project, target || (project.endpoints.find((e) => e.kind === 'local') || {}).name, fetchLocal, localClient).then(add),
  ]);
  const order = ['project', 'cli', 'plugins', 'login', 'docker', 'local-cm', 'base-image'];
  checks.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const summary = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) summary[c.status]++;
  return { checks, summary, healthy: summary.fail === 0 };
}

function parseDockerDate(s) {
  if (!s) return null;
  // "2026-11-30 10:12:01 +0000 UTC" (docker images) or ISO (docker inspect).
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(s).trim());
  const t = m ? Date.parse(`${m[1]}T${m[2]}Z`) : Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function firstLine(s) { return String(s || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || ''; }

/** Plain-text rendering for the CLI and the MCP server. */
function formatChecks({ checks, summary }) {
  const icon = { ok: '✔', warn: '!', fail: '✖', skip: '–' };
  const lines = checks.map((c) => `${icon[c.status]} ${c.label}: ${c.detail}${c.fix && c.status !== 'ok' ? `\n    Fix: ${c.fix}` : ''}`);
  lines.push('', `${summary.ok} ok · ${summary.warn} warning(s) · ${summary.fail} problem(s)`);
  return lines.join('\n');
}

module.exports = { runHealthCheck, formatChecks, execCapture, parseDockerDate, STALE_DAYS };
