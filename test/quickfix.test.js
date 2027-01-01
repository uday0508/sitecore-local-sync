'use strict';

// Check setup quick fixes: the right button for each problem, and what each fix runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-quickfix-'));
const { runFix, composeDir } = require('../src/core/fixes');
const { runHealthCheck } = require('../src/core/doctor');

const proj = (compose = true) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixproj-'));
  if (compose) {
    fs.mkdirSync(path.join(dir, 'local-containers'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'local-containers', 'docker-compose.yml'), 'services: {}');
  }
  return dir;
};
// A fake machine: Docker starts after Docker Desktop is launched; records every command.
function machine({ dockerRunning = false, engine = 'windows', failOn = null } = {}) {
  const calls = [];
  let up = dockerRunning;
  let os2 = engine;
  const run = async (cmd, args, opts = {}) => {
    const line = [path.basename(cmd), ...args].join(' ');
    calls.push({ line, cwd: opts.cwd });
    if (failOn && line.includes(failOn)) return { code: 1 };
    if (/Docker Desktop/.test(cmd)) {
      up = true;
      return { code: 0 };
    }
    if (/DockerCli/.test(cmd)) {
      os2 = 'windows';
      return { code: 0 };
    }
    if (cmd === 'docker' && args[0] === 'info') {
      if (!up) return { code: 1 };
      if (opts.onLine) opts.onLine(os2);
      return { code: 0 };
    }
    return { code: 0 };
  };
  return { run, calls, lines: () => calls.map((c) => c.line) };
}
const ctx = (root, m, extra = {}) => ({
  root,
  run: m.run,
  platform: 'win32',
  env: { ProgramFiles: 'C:\\Program Files' },
  pollMs: 1,
  waitMs: 2000,
  localHost: 'https://xmcloudcm.localhost',
  fetchLocal: async () => ({ status: 200 }),
  ...extra,
});

test('Start Docker: launches Docker Desktop, waits, switches to Windows containers, and stops there', async () => {
  const root = proj();
  const m = machine({ engine: 'linux' });
  const r = await runFix('docker-start', ctx(root, m));
  const l = m.lines();
  assert.ok(l.includes('Docker Desktop.exe'));
  assert.ok(l.includes('DockerCli.exe -SwitchWindowsEngine'));
  assert.ok(!l.some((x) => x.startsWith('docker compose')), 'containers are left to ./up.ps1');
  assert.match(r.message, /Docker is running\. Start your containers with \.\/up\.ps1/);
});
test('CLI fixes run in the project folder; a failing command gives a short error', async () => {
  const root = proj(false);
  const m = machine();
  await runFix('cli-update', ctx(root, m, { dotnet: 'dotnet' }));
  assert.deepEqual(m.lines(), ['dotnet tool update sitecore.cli', 'dotnet sitecore plugin init --overwrite']);
  assert.ok(m.calls.every((c) => c.cwd === root));
  await assert.rejects(
    runFix('cli-restore', ctx(root, machine({ failOn: 'tool restore' }), { dotnet: 'dotnet' })),
    /failed \(exit 1\)\. See the Log tab/,
  );
});

test('a missing program is named with what to do', async () => {
  const root = proj(false);
  const run = async () => {
    const e = new Error('spawn mkcert ENOENT');
    e.code = 'ENOENT';
    throw e;
  };
  await assert.rejects(runFix('cert-trust', { root, run }), /mkcert was not found\. Run your project's init\.ps1/);
});

test('composeDir finds the compose file at the root, in local-containers/ or docker/', () => {
  const a = proj();
  assert.equal(composeDir(a), path.join(a, 'local-containers'));
  const b = proj(false);
  fs.writeFileSync(path.join(b, 'compose.yml'), '');
  assert.equal(composeDir(b), b);
  assert.equal(composeDir(proj(false)), null);
});

test('Check setup puts the right button on each problem', async () => {
  const root = proj();
  fs.writeFileSync(path.join(root, 'sitecore.json'), '{}');
  const project = {
    root,
    sitecoreJson: {},
    userJson: { endpoints: { local: { host: 'https://xmcloudcm.localhost', allowWrite: true }, xmCloud: {} } },
    endpoints: [{ name: 'local', kind: 'local', host: 'https://xmcloudcm.localhost' }],
    hasToolManifest: true,
    hasUserJson: true,
  };
  const exec = async (cmd, args) =>
    args[0] === 'ps'
      ? { code: 1, stdout: '', stderr: 'error during connect: the docker daemon is not running' }
      : { code: 1, stdout: '', stderr: '' };
  const cli = async (args) =>
    args.includes('--version')
      ? '5.2.113'
      : 'Sitecore.DevEx.Extensibility.Serialization\nSitecore.DevEx.Extensibility.XMCloud';
  const r = await runHealthCheck({
    project,
    target: 'local',
    exec,
    cli,
    fetchLocal: async () => {
      throw new Error('refused');
    },
    now: Date.parse('2026-12-31T00:00:00Z'),
  });
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(by.cli.action && by.cli.action.id, 'cli-update');
  assert.ok(by.cli.action.confirm, 'asks first');
  assert.equal(by.docker.action.id, 'docker-start');
  assert.equal(by['local-cm'].action, undefined);
  assert.equal(by['local-cm'].fix, 'Start Docker (above), then run ./up.ps1.');
});

const { dockerReasonFrom } = require('../src/core/fixes');
const { preflightLocal } = require('../src/core/preflight');
const { AuthoringClient } = require('../src/core/graphql');

test('Docker errors are explained: port in use, Linux containers, missing .env value', () => {
  assert.match(
    dockerReasonFrom([
      'Error response from daemon: ports are not available: exposing port TCP 0.0.0.0:443 -> 0.0.0.0:0: listen tcp 0.0.0.0:443: bind: An attempt was made to access a socket',
    ]),
    /Port 443 is in use \(often IIS: run "iisreset \/stop"\)/,
  );
  assert.match(
    dockerReasonFrom(['Error: Bind for 0.0.0.0:8984 failed: port is already allocated']),
    /^Port 8984 is in use\. Free it/,
  );
  assert.match(
    dockerReasonFrom(['no matching manifest for linux/amd64 in the manifest list entries']),
    /Switch it to Windows containers/,
  );
  assert.match(
    dockerReasonFrom(['WARN[0000] The "SITECORE_ADMIN_PASSWORD" variable is not set. Defaulting to a blank string.']),
    /init\.ps1/,
  );
});
test('Check setup names why the CM container is unhealthy (health check + log) and offers the matching fix', async () => {
  const root = proj();
  const project = {
    root,
    sitecoreJson: {},
    userJson: { endpoints: { local: { host: 'https://xmcloudcm.localhost', allowWrite: true } } },
    endpoints: [{ name: 'local', kind: 'local', host: 'https://xmcloudcm.localhost' }],
    hasToolManifest: true,
    hasUserJson: true,
  };
  const cli = async (args) =>
    args.includes('--version')
      ? '6.0.23'
      : 'Sitecore.DevEx.Extensibility.Serialization\nSitecore.DevEx.Extensibility.XMCloud';
  const execFor = (health, log) => async (cmd, args) => {
    if (args[0] === 'ps')
      return {
        code: 0,
        stdout: 'contoso-world-cm-1\tcontoso-world-xmcloud-cm:1.0.1\tUp 5 minutes (unhealthy)\n',
        stderr: '',
      };
    if (args[0] === 'inspect') return { code: 0, stdout: JSON.stringify(health), stderr: '' };
    if (args[0] === 'logs') return { code: 0, stdout: log, stderr: '' };
    return { code: 1, stdout: '', stderr: '' };
  };
  const run = (exec) =>
    runHealthCheck({
      project,
      target: 'local',
      exec,
      cli,
      fetchLocal: async () => ({ status: 404 }),
      now: Date.parse('2026-12-31T00:00:00Z'),
    });

  let r = await run(
    execFor(
      { Status: 'unhealthy', FailingStreak: 12, Log: [{ Output: 'Status: 500' }] },
      'ERROR Sitecore license has expired. Expiration date: 2026-10-01',
    ),
  );
  let cm = r.checks.find((c) => c.id === 'local-cm');
  assert.match(cm.detail, /isn't up yet\. The Sitecore license is missing or expired\./);
  assert.match(cm.fix, /license\.xml/);
  assert.equal(cm.action, undefined, 'a license is not something DevSync can fix');
  assert.match(cm.evidence, /license has expired/);
  assert.match(r.checks.find((c) => c.id === 'docker').detail, /\(unhealthy\)/);

  r = await run(
    execFor(
      { Status: 'unhealthy', Log: [{ Output: 'Get http://localhost/healthz/ready: 503 Service Unavailable' }] },
      'nothing obvious',
    ),
  );
  cm = r.checks.find((c) => c.id === 'local-cm');
  assert.match(cm.detail, /health check fails: Get http:\/\/localhost\/healthz\/ready: 503/);
  assert.equal(cm.action.id, 'cm-logs');

  r = await run(
    execFor(
      { Status: 'unhealthy', Log: [] },
      'System.Data.SqlClient.SqlException: Cannot open database "Sitecore.Master"',
    ),
  );
  const db = r.checks.find((c) => c.id === 'local-cm');
  assert.match(db.detail, /can't reach its databases/);
  assert.equal(db.action, undefined);
});

test('a 404 from the local proxy means "CM not up yet", not "answers"', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf404-'));
  const project = {
    root: dir,
    userJson: { endpoints: { local: { host: 'https://xmcloudcm.localhost', allowWrite: true } } },
  };
  const problems = await preflightLocal({
    project,
    target: 'local',
    fetchLocal: async () => ({ status: 404 }),
    exec: async () => ({ code: 0, stdout: '' }),
  });
  assert.deepEqual(
    problems.map((p) => p.id),
    ['cm-no-route'],
  );

  const c = new AuthoringClient({
    host: 'https://xmcloudcm.localhost',
    tokenProvider: { getToken: async () => 't' },
    fetchImpl: async () => ({ status: 404, ok: false, text: async () => '404 page not found' }),
  });
  await assert.rejects(c.listSites(), /local CM isn't serving the Authoring API yet/);
});

test('Check setup: proxy 404 → "isn\'t up yet", no Log in button', async () => {
  const root = proj();
  const project = {
    root,
    sitecoreJson: {},
    userJson: { endpoints: { local: { host: 'https://xmcloudcm.localhost', allowWrite: true } } },
    endpoints: [{ name: 'local', kind: 'local', host: 'https://xmcloudcm.localhost' }],
    hasToolManifest: true,
    hasUserJson: true,
  };
  const exec = async (cmd, args) =>
    args[0] === 'ps'
      ? { code: 0, stdout: 'contoso-cm-1\tcontoso-xmcloud-cm:latest\tUp 3 minutes (health: starting)\n', stderr: '' }
      : { code: 1, stdout: '', stderr: '' };
  const cli = async (args) =>
    args.includes('--version')
      ? '6.0.23'
      : 'Sitecore.DevEx.Extensibility.Serialization\nSitecore.DevEx.Extensibility.XMCloud';
  const r = await runHealthCheck({
    project,
    target: 'local',
    exec,
    cli,
    fetchLocal: async () => ({ status: 404 }),
    localClient: {
      listSites: async () => {
        throw new Error('should not be called');
      },
    },
    now: Date.parse('2026-12-31T00:00:00Z'),
  });
  const cm = r.checks.find((c) => c.id === 'local-cm');
  assert.equal(cm.status, 'fail');
  assert.match(cm.detail, /isn't up yet/);
  assert.match(cm.fix, /\.\/up\.ps1/);
  assert.equal(cm.action, undefined);
});
