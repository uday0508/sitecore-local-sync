'use strict';

// One-click fixes: the right button for each problem, and each fix runs the commands its text names.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-fix-'));
const { runFix, composeDir } = require('../src/core/fixes');
const { runHealthCheck } = require('../src/core/doctor');

const proj = (compose = true) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fixproj-'));
  if (compose) { fs.mkdirSync(path.join(dir, 'local-containers'), { recursive: true }); fs.writeFileSync(path.join(dir, 'local-containers', 'docker-compose.yml'), 'services: {}'); }
  return dir;
};
// A fake machine: Docker starts after Docker Desktop is launched; records every command.
function machine({ dockerRunning = false, engine = 'windows', failOn = null } = {}) {
  const calls = []; let up = dockerRunning; let os2 = engine;
  const run = async (cmd, args, opts = {}) => {
    const line = [path.basename(cmd), ...args].join(' ');
    calls.push({ line, cwd: opts.cwd });
    if (failOn && line.includes(failOn)) return { code: 1 };
    if (/Docker Desktop/.test(cmd)) { up = true; return { code: 0 }; }
    if (/DockerCli/.test(cmd)) { os2 = 'windows'; return { code: 0 }; }
    if (cmd === 'docker' && args[0] === 'info') { if (!up) return { code: 1 }; if (opts.onLine) opts.onLine(os2); return { code: 0 }; }
    return { code: 0 };
  };
  return { run, calls, lines: () => calls.map((c) => c.line) };
}
const ctx = (root, m, extra = {}) => ({ root, run: m.run, platform: 'win32', env: { ProgramFiles: 'C:\\Program Files' }, pollMs: 1, waitMs: 2000, localHost: 'https://xmcloudcm.localhost', fetchLocal: async () => ({ status: 200 }), ...extra });

test('Start Docker: launches Docker Desktop, waits, switches to Windows containers, starts the containers', async () => {
  const root = proj();
  const m = machine({ engine: 'linux' });
  const r = await runFix('docker-start', ctx(root, m));
  const l = m.lines();
  assert.ok(l.includes('Docker Desktop.exe'));
  assert.ok(l.includes('DockerCli.exe -SwitchWindowsEngine'));
  const upCall = m.calls.find((c) => c.line === 'docker compose up -d');
  assert.ok(upCall); assert.equal(upCall.cwd, path.join(root, 'local-containers'), 'runs where the compose file is');
  assert.match(r.message, /Docker and your containers are running/);
});

test('Start containers waits until the CM answers, and says so when it never does', async () => {
  const root = proj();
  let n = 0;
  const ok = await runFix('containers-up', ctx(root, machine({ dockerRunning: true }), { fetchLocal: async () => ({ status: ++n > 2 ? 200 : 503 }) }));
  assert.match(ok.message, /CM answers/);
  await assert.rejects(runFix('containers-up', ctx(root, machine({ dockerRunning: true }), { fetchLocal: async () => { throw new Error('refused'); }, waitMs: 20 })), /did not answer within 10 minutes/);
});

test('CLI fixes run in the project folder; a failing command gives a short error', async () => {
  const root = proj(false);
  const m = machine();
  await runFix('cli-update', ctx(root, m, { dotnet: 'dotnet' }));
  assert.deepEqual(m.lines(), ['dotnet tool update sitecore.cli', 'dotnet sitecore plugin init --overwrite']);
  assert.ok(m.calls.every((c) => c.cwd === root));
  await assert.rejects(runFix('cli-restore', ctx(root, machine({ failOn: 'tool restore' }), { dotnet: 'dotnet' })), /failed \(exit 1\)\. See the Log tab/);
  await assert.rejects(runFix('containers-up', ctx(root, machine({ dockerRunning: true }))), /No docker-compose\.yml/);
});

test('a missing program is named with what to do', async () => {
  const root = proj(false);
  const run = async () => { const e = new Error('spawn mkcert ENOENT'); e.code = 'ENOENT'; throw e; };
  await assert.rejects(runFix('cert-trust', { root, run }), /mkcert was not found\. Run your project's init\.ps1/);
});

test('composeDir finds the compose file at the root, in local-containers/ or docker/', () => {
  const a = proj(); assert.equal(composeDir(a), path.join(a, 'local-containers'));
  const b = proj(false); fs.writeFileSync(path.join(b, 'compose.yml'), ''); assert.equal(composeDir(b), b);
  assert.equal(composeDir(proj(false)), null);
});

test('Check setup puts the right button on each problem', async () => {
  const root = proj();
  fs.writeFileSync(path.join(root, 'sitecore.json'), '{}');
  const project = { root, sitecoreJson: {}, userJson: { endpoints: { local: { host: 'https://xmcloudcm.localhost', allowWrite: true }, xmCloud: {} } }, endpoints: [{ name: 'local', kind: 'local', host: 'https://xmcloudcm.localhost' }], hasToolManifest: true, hasUserJson: true };
  const exec = async (cmd, args) => (args[0] === 'ps' ? { code: 1, stdout: '', stderr: 'error during connect: the docker daemon is not running' } : { code: 1, stdout: '', stderr: '' });
  const cli = async (args) => (args.includes('--version') ? '5.2.113' : 'Sitecore.DevEx.Extensibility.Serialization\nSitecore.DevEx.Extensibility.XMCloud');
  const r = await runHealthCheck({ project, target: 'local', exec, cli, fetchLocal: async () => { throw new Error('refused'); }, now: Date.parse('2026-12-31T00:00:00Z') });
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(by.cli.action && by.cli.action.id, 'cli-update'); assert.ok(by.cli.action.confirm, 'asks first');
  assert.equal(by.docker.action.id, 'docker-start');
  assert.equal(by['local-cm'].action, undefined, 'covered by Start Docker');
  assert.equal(by['local-cm'].fix, 'Starts with Docker (above).');
});
