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
 *               Known behaviour changes (BASE_IMAGE_CHANGES) are named, with the project's code that
 *               they affect (see codeScan.js).
 *
 * Every external call goes through injectable functions (exec, cli, fetchLocal, localClient),
 * so the checks are testable without Docker, dotnet or a CM.
 */
const { execFile } = require('child_process');
const { runCli } = require('./workspace');
const { cliSessionProvider } = require('./auth');
const { resolveEndpoint, isLocalHost } = require('./project');
const { scanProject } = require('./codeScan');
const { action, composeDir } = require('./fixes');
const { diagnoseCm } = require('./cmHealth');

const STALE_DAYS = 30;
const CM_IMAGE = /(sitecore-)?(xmcloud|sitecoreai)[\w.-]*-cm\b|[/_-]cm:/i;
const CM_NAME = /(^|[-_])cm([-_]\d+)?$/i;

/** Run a program and capture its output. Never throws: missing programs come back as { missing }. */
function execCapture(cmd, args, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          missing: !!(err && err.code === 'ENOENT'),
          timedOut: !!(err && err.killed),
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        });
      },
    );
  });
}

/** Sitecore CLI output as one string; throws with the output on failure. */
async function cliCapture(args, { cwd, dotnet }) {
  const lines = [];
  await runCli(args, {
    cwd,
    dotnet,
    idleMs: 60000,
    onLine: (l, kind) => {
      if (kind !== 'cmd') lines.push(l);
    },
  }).catch((e) => {
    e.output = lines.join('\n');
    throw e;
  });
  return lines.join('\n');
}

const result = (id, label, status, detail, fix = '') => ({ id, label, status, detail, fix });

function checkProject(project) {
  const missing = [];
  if (!project.hasUserJson) missing.push('.sitecore/user.json');
  if (!project.hasToolManifest) missing.push('.config/dotnet-tools.json');
  if (!missing.length) return result('project', 'Project', 'ok', `${project.root}`);
  return result(
    'project',
    'Project',
    missing.includes('.sitecore/user.json') ? 'fail' : 'warn',
    `Missing ${missing.join(' and ')}.`,
    missing.includes('.sitecore/user.json')
      ? `In the project folder run "${loginCommand(project.root)}", then connect an environment.`
      : 'Run "dotnet tool restore" in the project folder.',
  );
}

async function checkCli(cli, root) {
  let out;
  try {
    out = await cli(['sitecore', '--version']);
  } catch (e) {
    return [
      result(
        'cli',
        'Sitecore CLI',
        'fail',
        `The Sitecore CLI didn't run (${firstLine(e.output || e.message)}).`,
        'Run "dotnet tool restore" in the project folder.',
      ),
      result('plugins', 'CLI plugins', 'skip', 'Skipped: the Sitecore CLI is not available.'),
    ];
  }
  const version = (/(\d+\.\d+\.\d+)/.exec(out) || [])[1] || 'unknown';
  const major = parseInt(version, 10);
  // Newer CLI releases dropped the "cloud" keyword (dotnet sitecore login). Find out which this is.
  let form = '';
  try {
    await cli(['sitecore', 'cloud', '--help']);
    form = 'cloud';
    rememberForm(root, 'cloud');
  } catch (e) {
    if (
      /Unrecognized command or argument|is not a (valid|recognized) command|Unknown command/i.test(
        `${e.output || ''} ${e.message}`,
      )
    ) {
      form = 'plain';
      rememberForm(root, 'plain');
    }
  }
  const formNote =
    form === 'plain'
      ? ' · commands without "cloud" (dotnet sitecore login)'
      : form === 'cloud'
        ? ' · "cloud" commands (dotnet sitecore cloud login)'
        : '';
  const cliCheck =
    major && major < 6
      ? result(
          'cli',
          'Sitecore CLI',
          'warn',
          `Version ${version}${formNote}; 6 or later is expected.`,
          'Run "dotnet tool update sitecore.cli", then "dotnet sitecore plugin init --overwrite".',
        )
      : result('cli', 'Sitecore CLI', 'ok', `Version ${version}${formNote}`);
  let plugins;
  try {
    plugins = await cli(['sitecore', 'plugin', 'list']);
  } catch (e) {
    return [
      cliCheck,
      result(
        'plugins',
        'CLI plugins',
        'warn',
        `Couldn't list plugins (${firstLine(e.output || e.message)}).`,
        'Run "dotnet sitecore plugin list" to see why.',
      ),
    ];
  }
  const need = [
    ['Serialization', /Extensibility\.Serialization/i],
    ['XM Cloud', /Extensibility\.(XMCloud|SitecoreAI)/i],
  ]
    .filter(([, re]) => !re.test(plugins))
    .map(([n]) => n);
  return [
    cliCheck,
    need.length
      ? result(
          'plugins',
          'CLI plugins',
          'fail',
          `Missing the ${need.join(' and ')} plugin.`,
          `Run ${need.map((n) => `"dotnet sitecore plugin add -n Sitecore.DevEx.Extensibility.${n === 'XM Cloud' ? 'XMCloud' : n}"`).join(' and ')}.`,
        )
      : result('plugins', 'CLI plugins', 'ok', 'Serialization and XM Cloud plugins installed'),
  ];
}

async function checkLogin(project, source, fetchImpl) {
  const cloud = project.endpoints.filter((e) => e.kind === 'cloud');
  const name = source && cloud.find((e) => e.name === source) ? source : cloud[0] && cloud[0].name;
  if (!name)
    return result(
      'login',
      'Cloud login',
      'warn',
      'No cloud environment connected.',
      'Use "Add cloud environment" in the connection settings.',
    );
  try {
    const ep = resolveEndpoint(project.userJson, name);
    const org = tokenOrg(await cliSessionProvider({ endpoint: ep, fetchImpl }).getToken());
    const orgText = org.name ? ` to "${org.name}"` : '';
    // The login is for one organization. An environment of another one connects, but shows no content.
    if (orgMismatch(ep.host, { org }) === true) {
      return result(
        'login',
        'Cloud login',
        'warn',
        `Signed in${orgText}, but "${name}" (${hostOrgKey(ep.host)}…) looks like it belongs to a different organization. It will show no sites.`,
        `Run "${logoutCommand(project.root)}", then "${loginCommand(project.root)}" and pick the organization that owns "${name}" in the browser.`,
      );
    }
    return result('login', 'Cloud login', 'ok', `Signed in${orgText} (checked with "${name}")`);
  } catch (e) {
    return result(
      'login',
      'Cloud login',
      'fail',
      e.message,
      `In the project folder run "${loginCommand(project.root)}", then reconnect.`,
    );
  }
}

/** Docker, the running CM container, and the CM base image age. */
async function checkDocker(exec, now, scan = () => null) {
  const ps = await exec('docker', ['ps', '--format', '{{.Names}}\t{{.Image}}\t{{.Status}}']);
  if (ps.missing) {
    return [
      result('docker', 'Docker', 'fail', 'Docker not found.', 'Install Docker Desktop, then restart DevSync.'),
      result('base-image', 'CM base image', 'skip', 'Skipped: Docker is not available.'),
    ];
  }
  if (ps.code !== 0) {
    return [
      result(
        'docker',
        'Docker',
        'fail',
        'Docker is not running.',
        'Start Docker Desktop (Windows containers), then run ./up.ps1.',
      ),
      result('base-image', 'CM base image', 'skip', 'Skipped: Docker is not running.'),
    ];
  }
  const rows = ps.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      const [name, image, status] = l.split('\t');
      return { name, image, status };
    });
  const cm = rows.find((r) => CM_IMAGE.test(r.image || '')) || rows.find((r) => CM_NAME.test(r.name || ''));
  const health = cm
    ? /\(unhealthy\)/i.test(cm.status)
      ? ' (unhealthy)'
      : /health: starting/i.test(cm.status)
        ? ' (starting)'
        : ''
    : '';
  const docker = cm
    ? { ...result('docker', 'Docker', 'ok', `${cm.name} is running${health}`), container: cm.name }
    : result('docker', 'Docker', 'fail', 'No CM container is running.', 'Run ./up.ps1 in the project folder.');
  return [docker, await checkBaseImage(exec, cm, now, scan)];
}

async function checkBaseImage(exec, cm, now, scan = () => null) {
  // The newest Sitecore CM base image pulled to this machine. A project image (built FROM it)
  // can't tell its base age reliably, so the base images themselves are what we date.
  const list = await exec('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}']);
  const bases =
    list.code === 0
      ? list.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => {
            const [ref, created] = l.split('\t');
            return { ref, created: parseDockerDate(created) };
          })
          .filter(
            (b) => /scr\.sitecore\.com\//i.test(b.ref) && /(xmcloud|sitecoreai)[\w.-]*-cm:/i.test(b.ref) && b.created,
          )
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
  const age = `${tag || pick.ref} · ${days === 1 ? '1 day' : days + ' days'} old`;
  const update = 'Run "docker compose pull", then ./up.ps1.';

  // Behaviour changes the cloud already has. A local image from before one of them behaves like
  // the old cloud, so code that breaks in the cloud can still work locally.
  const behind = BASE_IMAGE_CHANGES.filter((c) => now >= c.date && pick.created < c.date);
  const code = behind.length || BASE_IMAGE_CHANGES.some((c) => c.scan && now >= c.date) ? safeScan(scan) : null;
  for (const c of behind) {
    if (c.matchedBy && code && c.matchedBy(code)) continue; // a patch already gives the cloud's behaviour
    const uses = c.uses && code ? c.uses(code) : '';
    return result(
      'base-image',
      'CM base image',
      'warn',
      `${days} days old · ${c.detail}${uses ? ` ${uses}` : ''}`,
      `${update}${c.fixAlso ? ` ${c.fixAlso}` : ''}`,
    );
  }
  for (const c of BASE_IMAGE_CHANGES) {
    const note = now >= c.date && c.note && code ? c.note(code) : null;
    if (note) return result('base-image', 'CM base image', 'warn', note.detail, note.fix);
  }
  if (days <= STALE_DAYS) return result('base-image', 'CM base image', 'ok', age);
  return result(
    'base-image',
    'CM base image',
    'warn',
    `${days} days old (${tag}); the cloud runs the newest one.`,
    update,
  );
}

function safeScan(scan) {
  try {
    return scan() || null;
  } catch {
    return null;
  }
}
const place = (u) => `${u.file.replace(/\\/g, '/')}:${u.line}`;

/** Base-image changes that make an older local CM behave differently from the cloud. */
const BASE_IMAGE_CHANGES = [
  {
    // SitecoreAI changelog, 29 Sep 2026: "Changes to JSON serialization in SitecoreAI".
    date: Date.parse('2026-11-29T00:00:00Z'),
    scan: true,
    detail: "older than the cloud's 29 Nov 2026 base image (stricter PipelineArgs JSON serialization).",
    uses: (code) =>
      code.customData.length
        ? `Your code uses PipelineArgs.CustomData (${code.customData.length}×, e.g. ${place(code.customData[0])}); it can work here and fail in the cloud.`
        : '',
    fixAlso: 'Or set PipelineArgs.DisableUnsafeSerialization to true in a patch file.',
    matchedBy: (code) => code.setting === true,
    note: (code) =>
      code.setting === false
        ? {
            detail: `PipelineArgs.DisableUnsafeSerialization is false (${code.settingFile.replace(/\\/g, '/')}): a temporary fallback.`,
            fix: 'Fix the code that needs it, then remove the setting.',
          }
        : null,
  },
];

async function checkLocalCm(project, target, fetchLocal, localClient) {
  const ep = target && resolveEndpoint(project.userJson, target);
  if (!ep || !ep.host)
    return result(
      'local-cm',
      'Local CM',
      'fail',
      'No local CM endpoint.',
      'Run "dotnet sitecore connect --ref xmcloud --cm https://xmcloudcm.localhost --allow-write true -n local" in the project folder.',
    );
  if (!isLocalHost(ep.host))
    return result('local-cm', 'Local CM', 'skip', `"${target}" is a cloud environment, not a local CM.`);
  const base = /^https?:\/\//i.test(ep.host) ? ep.host.replace(/\/+$/, '') : `https://${ep.host}`;
  let res;
  try {
    res = await fetchLocal(`${base}/healthz/live`, { method: 'GET', signal: AbortSignal.timeout(15000) });
  } catch (e) {
    const cert =
      e.code === 'LOCAL_CERT_UNTRUSTED' ||
      /certificate|CERT_|SELF_SIGNED/i.test(`${e.code} ${e.message} ${e.cause && e.cause.code}`);
    return cert
      ? result(
          'local-cm',
          'Local CM',
          'fail',
          `${base} uses a certificate this computer doesn't trust.`,
          'Run "mkcert -install" once.',
        )
      : result(
          'local-cm',
          'Local CM',
          'fail',
          `${base} did not answer.`,
          'Run ./up.ps1, wait for the CM, then check again.',
        );
  }
  if (res.status >= 500)
    return result(
      'local-cm',
      'Local CM',
      'warn',
      `${base} returns HTTP ${res.status}; it may still be starting.`,
      'Wait a minute. If it stays, run "docker compose logs cm".',
    );
  if (res.status === 404)
    return result(
      'local-cm',
      'Local CM',
      'fail',
      `${base} isn't up yet: the proxy has no healthy CM to route to (404).`,
      'Run ./up.ps1, then wait for the CM.',
    );
  if (!localClient) return result('local-cm', 'Local CM', 'ok', `${base} answers`);
  try {
    const sites = await localClient.listSites();
    return result(
      'local-cm',
      'Local CM',
      'ok',
      `${base} answers · Authoring API works (${sites.length} site${sites.length === 1 ? '' : 's'})`,
    );
  } catch (e) {
    return result(
      'local-cm',
      'Local CM',
      'warn',
      `Authoring API failed: ${firstLine(e.message)}`,
      `Run "${loginCommand(project.root)}"; the local endpoint needs --allow-write true.`,
    );
  }
}

/**
 * Run every check. onCheck(result) is called as each one finishes, so a UI can fill in live.
 * Returns { checks, summary: { ok, warn, fail, skip }, healthy }.
 */
async function runHealthCheck({
  project,
  source,
  target,
  dotnet,
  fetchLocal = fetch,
  fetchImpl = fetch,
  localClient = null,
  exec = execCapture,
  cli,
  now = Date.now(),
  onCheck = () => {},
  scan,
}) {
  const scanCode = scan || (() => scanProject(project.root));
  const cliRun = cli || ((args) => cliCapture(args, { cwd: project.root, dotnet }));
  const checks = [];
  const add = (list) => {
    for (const c of [].concat(list)) {
      checks.push(c);
      onCheck(c);
    }
  };
  add(checkProject(project));
  await Promise.all([
    checkCli(cliRun, project.root).then(add),
    checkLogin(project, source, fetchImpl).then(add),
    checkDocker(exec, now, scanCode).then(add),
    checkLocalCm(
      project,
      target || (project.endpoints.find((e) => e.kind === 'local') || {}).name,
      fetchLocal,
      localClient,
    ).then(add),
  ]);
  const order = ['project', 'cli', 'plugins', 'login', 'docker', 'local-cm', 'base-image'];
  checks.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  await explainLocalCm(checks, exec);
  attachActions(checks, project);
  for (const c of checks) delete c.container;
  const summary = { ok: 0, warn: 0, fail: 0, skip: 0 };
  for (const c of checks) summary[c.status]++;
  return { checks, summary, healthy: summary.fail === 0 };
}

/** When the CM container runs but the CM doesn't answer, say why (health check + log). */
async function explainLocalCm(checks, exec) {
  const cm = checks.find((c) => c.id === 'local-cm');
  const docker = checks.find((c) => c.id === 'docker');
  if (
    !cm ||
    !docker ||
    !docker.container ||
    cm.status === 'ok' ||
    !/isn't up yet|did not answer|not serving/i.test(cm.detail || '')
  )
    return;
  const d = await diagnoseCm(exec, docker.container).catch(() => null);
  if (!d || !d.reason) return;
  const host = (/^(https?:\/\/[^\s/]+)/.exec(cm.detail) || [])[1] || 'The local CM';
  cm.status = d.state === 'starting' ? 'warn' : 'fail';
  cm.detail = `${host} isn't up yet. ${d.reason}`;
  cm.fix = d.fix;
  cm.cmFix = d.fixId || 'none';
  if (d.evidence && d.evidence !== d.reason) cm.evidence = d.evidence;
}

/** The one-click fix for each problem DevSync can fix by itself (see fixes.js). */
function attachActions(checks, project) {
  const by = Object.fromEntries(checks.map((c) => [c.id, c]));
  const hasCompose = !!composeDir(project.root);
  for (const c of checks) {
    if (c.status === 'ok' || c.status === 'skip') continue;
    const d = c.detail || '';
    let id = null;
    if (c.cmFix) {
      if (c.cmFix !== 'none' && hasCompose) c.action = action(c.cmFix);
      delete c.cmFix;
      continue;
    }
    if (c.id === 'cli') id = c.status === 'fail' ? 'cli-restore' : 'cli-update';
    else if (c.id === 'plugins' && c.status === 'fail') id = 'plugins-install';
    else if (c.id === 'login')
      id = /different organization/i.test(d) ? 'login-org' : /No cloud environment/i.test(d) ? null : 'login';
    else if (c.id === 'docker') id = /not running/i.test(d) ? 'docker-start' : null;
    else if (c.id === 'local-cm') {
      if (/No local CM endpoint/i.test(d)) id = 'local-connect';
      else if (/certificate/i.test(d)) id = 'cert-trust';
      else if (/did not answer|isn't up yet/i.test(d)) {
        if (by.docker && by.docker.status === 'fail' && /not running/i.test(by.docker.detail || ''))
          c.fix = 'Start Docker (above), then run ./up.ps1.';
      } else if (/HTTP 5\d\d/i.test(d) && hasCompose) id = 'cm-logs';
      else if (/Authoring API failed/i.test(d)) id = /\b404\b|not serving/i.test(d) ? null : 'login';
    }
    if (id) c.action = action(id);
  }
  // The login message already names the command; keep the row to one sentence.
  if (by.login && by.login.status === 'fail') by.login.detail = String(by.login.detail).split(/(?<=\.)\s/)[0];
}

function parseDockerDate(s) {
  if (!s) return null;
  // "2026-11-30 10:12:01 +0000 UTC" (docker images) or ISO (docker inspect).
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/.exec(String(s).trim());
  const t = m ? Date.parse(`${m[1]}T${m[2]}Z`) : Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

function firstLine(s) {
  return (
    String(s || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || ''
  );
}

/** Plain-text rendering for the CLI and the MCP server. */
function formatChecks({ checks, summary }) {
  const icon = { ok: '✔', warn: '!', fail: '✖', skip: '–' };
  const lines = checks.map(
    (c) => `${icon[c.status]} ${c.label}: ${c.detail}${c.fix && c.status !== 'ok' ? `\n    Fix: ${c.fix}` : ''}`,
  );
  lines.push('', `${summary.ok} ok · ${summary.warn} warning(s) · ${summary.fail} problem(s)`);
  return lines.join('\n');
}

module.exports = { runHealthCheck, formatChecks, execCapture, parseDockerDate, STALE_DAYS };
