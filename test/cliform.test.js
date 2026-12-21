'use strict';

// Newer Sitecore CLI releases dropped the "cloud" keyword. And a CLI login for the wrong
// organization connects but shows "0 site(s)". Both are handled here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-cliform-'));
const { listProjects, listEnvironments, connectEnvironment, detectCloudForm } = require('../src/core/environments');
const { loginCommand, logoutCommand } = require('../src/core/cliForm');
const { tokenOrg, hostOrgKey, orgMismatch } = require('../src/core/orgs');
const { loadProject } = require('../src/core/project');
const { createHost } = require('../src/host/handlers');
const { runHealthCheck } = require('../src/core/doctor');
const { tempProject } = require('./helpers');

const HONDA = 'https://xmc-hondamotorc2e12-hondaworld1217-dev6f49.sitecorecloud.io';
const BIZ = 'xmc-biztechnosy12ff-xmcf8ac-yourfirstxm6906.sitecorecloud.io';
const jwtWith = (claims) => `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims })).toString('base64url')}.y`;
const BIZ_TOKEN = jwtWith({ 'https://auth.sitecorecloud.io/claims/org_id': 'org_123', 'https://auth.sitecorecloud.io/claims/org_display_name': 'BizTech Nosys' });

/** A fake "dotnet" that speaks either the "cloud" form or the newer form without it. */
function fakeCli(form) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fakecli-'));
  const script = path.join(dir, 'dotnet');
  fs.writeFileSync(script, `#!/usr/bin/env node
const args = process.argv.slice(2);
require('fs').appendFileSync(require('path').join(process.cwd(), 'cli.log'), args.join(' ') + '\\n');
const hasCloud = args[1] === 'cloud';
if (${JSON.stringify(form)} === 'plain' && hasCloud) { console.error("Unrecognized command or argument 'cloud'."); process.exit(1); }
if (${JSON.stringify(form)} === 'cloud' && !hasCloud && ['project', 'login'].includes(args[1])) { console.error("Unrecognized command or argument '" + args[1] + "'."); process.exit(1); }
const a = args.join(' ');
if (a.includes('--help')) console.log('Usage: sitecore cloud [command]');
else if (a.includes('project list')) console.log('[{"id":"p1","name":"Biztech"}]');
else if (a.includes('environment list')) console.log(JSON.stringify([{ id: 'e1', name: 'yourfirstxm', host: '${BIZ}' }]));
else if (a.includes('environment connect')) {
  const f = '.sitecore/user.json'; const u = JSON.parse(require('fs').readFileSync(f, 'utf8'));
  u.endpoints.biz = { ref: 'xmCloud', allowWrite: false, host: 'https://${BIZ}' };
  require('fs').writeFileSync(f, JSON.stringify(u));
}
`);
  fs.chmodSync(script, 0o755);
  return script;
}

function project({ token = BIZ_TOKEN } = {}) {
  const dir = tempProject();
  const f = path.join(dir, '.sitecore', 'user.json');
  const uj = JSON.parse(fs.readFileSync(f, 'utf8'));
  uj.endpoints.xmCloud.accessToken = token;
  uj.endpoints.dev = { ref: 'xmCloud', host: HONDA };
  fs.writeFileSync(f, JSON.stringify(uj));
  return dir;
}

test('commands work with the newer CLI that has no "cloud" keyword, and hints follow it', async () => {
  const root = project();
  const dotnet = fakeCli('plain');
  assert.deepEqual(await listProjects(root, { dotnet }), [{ id: 'p1', name: 'Biztech' }]);
  assert.equal(loginCommand(root), 'dotnet sitecore login');
  assert.equal(logoutCommand(root), 'dotnet sitecore logout');
  await listEnvironments(root, 'p1', { dotnet });
  await connectEnvironment(root, 'e1', { dotnet });
  const log = fs.readFileSync(path.join(root, 'cli.log'), 'utf8').trim().split('\n');
  assert.deepEqual(log, ['sitecore cloud project list --json', 'sitecore project list --json', 'sitecore environment list --project-id p1 --json', 'sitecore environment connect --environment-id e1'],
    'tries "cloud" once, then remembers the form for this project');
  assert.ok(loadProject(root).endpoints.some((e) => e.name === 'biz'));
});

test('the "cloud" form keeps working, and detection does not change anything', async () => {
  const root = project();
  const dotnet = fakeCli('cloud');
  assert.equal(await detectCloudForm(root, { dotnet }), 'cloud');
  assert.equal(loginCommand(root), 'dotnet sitecore cloud login');
  await listProjects(root, { dotnet });
  const plainRoot = project();
  assert.equal(await detectCloudForm(plainRoot, { dotnet: fakeCli('plain') }), 'plain');
  assert.equal(loginCommand(plainRoot), 'dotnet sitecore login');
});

test('organization helpers', () => {
  assert.equal(hostOrgKey(HONDA), 'hondamotorc');
  assert.equal(hostOrgKey(BIZ), 'biztechnosy');
  assert.equal(hostOrgKey('https://xmcloudcm.localhost'), null);
  assert.deepEqual(tokenOrg(BIZ_TOKEN), { id: 'org_123', name: 'BizTech Nosys' });
  assert.deepEqual(tokenOrg('not-a-jwt'), { id: null, name: null });
  assert.equal(orgMismatch(HONDA, { orgHosts: [BIZ] }), true);
  assert.equal(orgMismatch(BIZ, { orgHosts: [BIZ] }), false);
  assert.equal(orgMismatch(HONDA, { org: { name: 'BizTech Nosys' } }), true);
  assert.equal(orgMismatch(HONDA, { org: { name: 'Honda Motor Co' } }), false);
  assert.equal(orgMismatch(HONDA, {}), null, 'nothing to compare');
});

function hostWith(sites, platformExtra = {}) {
  return createHost({ settings: { get: () => ({}), set: (x) => x }, secrets: { get: async () => null, set: async () => {} }, send: () => {}, ...platformExtra }, {
    createSourceClient: (p, name) => ({
      endpoint: `${HONDA}/sitecore/api/authoring/graphql/v1/`,
      tokenProvider: { mode: 'cli', getToken: async () => BIZ_TOKEN },
      listSites: async () => sites,
      getItemWithChildren: async () => ({ path: '/sitecore/content', children: [] }),
      name,
    }),
  });
}

test('"Connected · 0 site(s)" explains the organization mismatch and offers the right login', async () => {
  const root = project();
  const host = hostWith([]);
  await host.handle('project:open', { root });
  const r = await host.handle('source:connect', { source: 'dev' });
  assert.equal(r.ok, true);
  const d = r.data.diagnosis;
  assert.equal(d.mismatch, true);
  assert.equal(d.envKey, 'hondamotorc');
  assert.match(d.message, /Your CLI login is for "BizTech Nosys", and "dev" looks like it belongs to a different organization \(hondamotorc…\)/);
  assert.match(d.fix, /logout", then ".*login"/);
  const login = await host.handle('login:start');
  assert.equal(login.ok, true);
  assert.equal(login.data.opened, false, 'no terminal on this platform: the commands are shown');
  assert.match(login.data.login, /login$/);

  const ok = await hostWith([{ name: 'a', rootPath: '/sitecore/content/a' }]).handle('project:open', { root });
  assert.equal(ok.ok, true);
});

test('a platform with a terminal runs logout + login there', async () => {
  const root = project();
  let ran = null;
  const host = hostWith([], { startLogin: async (r, cmds) => { ran = { r, ...cmds }; return true; } });
  await host.handle('project:open', { root });
  const res = await host.handle('login:start');
  assert.equal(res.data.opened, true);
  assert.equal(ran.r, root);
  assert.match(ran.logout, /logout$/);
});

test('Check setup flags a login for another organization', async () => {
  const p = loadProject(project());
  const r = await runHealthCheck({ project: p, source: 'dev', target: 'local', exec: async () => ({ code: 1, missing: true, stdout: '', stderr: '' }), cli: async (args) => (args.includes('--version') ? '6.0.23' : 'Sitecore.DevEx.Extensibility.Serialization\nSitecore.DevEx.Extensibility.XMCloud'), fetchLocal: async () => ({ status: 200 }) });
  const login = r.checks.find((c) => c.id === 'login');
  assert.equal(login.status, 'warn');
  assert.match(login.detail, /Signed in to "BizTech Nosys", but "dev" \(hondamotorc…\) looks like it belongs to a different organization/);
  assert.match(login.fix, /pick the organization that owns "dev"/);
});
