'use strict';

// "Check setup": every check with injected Docker / CLI / CM answers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-doctor-'));
const { loadProject } = require('../src/core/project');
const { runHealthCheck, formatChecks, parseDockerDate } = require('../src/core/doctor');
const { tempProject } = require('./helpers');

const NOW = Date.parse('2026-12-14T10:00:00Z');
const jwt = (expSec) => `x.${Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url')}.y`;

function projectWith({ manifest = true, tokenFresh = true } = {}) {
  const dir = tempProject();
  if (manifest) {
    fs.mkdirSync(path.join(dir, '.config'));
    fs.writeFileSync(path.join(dir, '.config', 'dotnet-tools.json'), '{}');
  }
  const uj = JSON.parse(fs.readFileSync(path.join(dir, '.sitecore', 'user.json'), 'utf8'));
  uj.endpoints.xmCloud.accessToken = jwt(Math.floor((tokenFresh ? Date.now() + 3600e3 : Date.now() - 3600e3) / 1000));
  if (!tokenFresh) uj.endpoints.xmCloud.refreshToken = 'expired';
  fs.writeFileSync(path.join(dir, '.sitecore', 'user.json'), JSON.stringify(uj));
  return loadProject(dir);
}

const healthyExec = async (cmd, args) => {
  if (args[0] === 'ps')
    return {
      code: 0,
      stdout: 'acme-cm-1\tacme-xmcloud-cm:latest\tUp 2 hours (healthy)\nacme-traefik-1\ttraefik:v2\tUp 2 hours\n',
      stderr: '',
    };
  if (args[0] === 'images')
    return {
      code: 0,
      stdout:
        'scr.sitecore.com/xmcloud/xmcloud-cm:1-ltsc2022\t2026-12-01 09:00:00 +0000 UTC\nscr.sitecore.com/xmcloud/xmcloud-cm:1.9.1-ltsc2022\t2026-08-01 09:00:00 +0000 UTC\n',
      stderr: '',
    };
  return { code: 1, stdout: '', stderr: 'unexpected' };
};
const healthyCli = async (args) =>
  args.includes('--version')
    ? '6.0.23+abc'
    : 'Sitecore.DevEx.Extensibility.Serialization v6.0.23\nSitecore.DevEx.Extensibility.XMCloud v1.1.99';
const okFetch = async () => ({ status: 200 });
const localClient = { listSites: async () => [{ name: 'a' }, { name: 'b' }] };
const failingTokenFetch = async () => ({
  ok: false,
  status: 400,
  text: async () => JSON.stringify({ error: 'invalid_grant' }),
});

test('a healthy machine: every check passes', async () => {
  const r = await runHealthCheck({
    project: projectWith(),
    target: 'local',
    exec: healthyExec,
    cli: healthyCli,
    fetchLocal: okFetch,
    localClient,
    now: NOW,
  });
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.deepEqual(
    r.checks.map((c) => c.id),
    ['project', 'cli', 'plugins', 'login', 'docker', 'local-cm', 'base-image'],
  );
  for (const c of r.checks) assert.equal(c.status, 'ok', `${c.id}: ${c.detail}`);
  assert.match(by.cli.detail, /6\.0\.23/);
  assert.match(by.docker.detail, /acme-cm-1/);
  assert.match(by['local-cm'].detail, /2 site/);
  assert.match(by['base-image'].detail, /1-ltsc2022 · 13 day/, 'the newest base image is the one dated');
  assert.equal(r.healthy, true);
  assert.match(formatChecks(r), /7 ok · 0 warning\(s\) · 0 problem\(s\)/);
});

test('problems come back with a fix: Docker stopped, plugin missing, login expired, untrusted certificate', async () => {
  const exec = async () => ({
    code: 1,
    stdout: '',
    stderr: 'error during connect: open //./pipe/docker_engine: The system cannot find the file specified.',
  });
  const cli = async (args) =>
    args.includes('--version') ? '6.0.23' : 'Sitecore.DevEx.Extensibility.Serialization v6.0.23';
  const certFetch = async () => {
    const e = new Error('certificate not trusted');
    e.code = 'LOCAL_CERT_UNTRUSTED';
    throw e;
  };
  const r = await runHealthCheck({
    project: projectWith({ tokenFresh: false }),
    target: 'local',
    exec,
    cli,
    fetchLocal: certFetch,
    fetchImpl: failingTokenFetch,
    now: NOW,
  });
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(by.docker.status, 'fail');
  assert.match(by.docker.fix, /Start Docker Desktop/);
  assert.equal(by['base-image'].status, 'skip');
  assert.equal(by.plugins.status, 'fail');
  assert.match(by.plugins.fix, /Extensibility\.XMCloud/);
  assert.equal(by.login.status, 'fail');
  assert.match(by.login.fix, /cloud login/);
  assert.equal(by['local-cm'].status, 'fail');
  assert.match(by['local-cm'].fix, /mkcert -install/);
  assert.equal(r.healthy, false);
});

test('Docker missing, no CM container, CLI not restored, old base image', async () => {
  const missing = await runHealthCheck({
    project: projectWith({ manifest: false }),
    target: 'local',
    exec: async () => ({ missing: true, code: 1, stdout: '', stderr: '' }),
    cli: async () => {
      const e = new Error('exit 1');
      e.output = 'Could not execute because the specified command or file was not found.';
      throw e;
    },
    fetchLocal: okFetch,
    now: NOW,
  });
  const m = Object.fromEntries(missing.checks.map((c) => [c.id, c]));
  assert.equal(m.project.status, 'warn');
  assert.match(m.project.fix, /dotnet tool restore/);
  assert.equal(m.cli.status, 'fail');
  assert.equal(m.plugins.status, 'skip');
  assert.equal(m.docker.status, 'fail');
  assert.match(m.docker.detail, /not found/);

  const old = async (cmd, args) => {
    if (args[0] === 'ps') return { code: 0, stdout: 'acme-traefik-1\ttraefik:v2\tUp\n', stderr: '' };
    if (args[0] === 'images')
      return {
        code: 0,
        stdout: 'scr.sitecore.com/xmcloud/xmcloud-cm:1-ltsc2022\t2026-09-01 09:00:00 +0000 UTC\n',
        stderr: '',
      };
    return { code: 1, stdout: '', stderr: '' };
  };
  const r = await runHealthCheck({
    project: projectWith(),
    target: 'local',
    exec: old,
    cli: healthyCli,
    fetchLocal: async () => ({ status: 503 }),
    now: NOW,
  });
  const by = Object.fromEntries(r.checks.map((c) => [c.id, c]));
  assert.equal(by.docker.status, 'fail');
  assert.match(by.docker.fix, /up\.ps1/);
  assert.equal(by['base-image'].status, 'warn');
  assert.match(by['base-image'].detail, /104 days old/);
  assert.equal(by['local-cm'].status, 'warn');
  assert.match(by['local-cm'].detail, /503/);
});

test('docker dates parse in both formats', () => {
  assert.equal(parseDockerDate('2026-12-01 09:00:00 +0000 UTC'), Date.parse('2026-12-01T09:00:00Z'));
  assert.equal(parseDockerDate('2026-12-01T09:00:00.123456789Z'), Date.parse('2026-12-01T09:00:00Z'));
  assert.equal(parseDockerDate(''), null);
});
