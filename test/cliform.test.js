'use strict';
const { runLogin, parseLoginLine } = require('../src/core/login');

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

const CONTOSO = 'https://xmc-contosomotor2e12-contosoweb1217-dev6f49.sitecorecloud.io';
const BIZ = 'xmc-fabrikampar12ff-xmcf8ac-firstsite6906.sitecorecloud.io';
const jwtWith = (claims) =>
  `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims })).toString('base64url')}.y`;
const BIZ_TOKEN = jwtWith({
  'https://auth.sitecorecloud.io/claims/org_id': 'org_123',
  'https://auth.sitecorecloud.io/claims/org_display_name': 'Fabrikam Partners',
});

/** A fake "dotnet" that speaks either the "cloud" form or the newer form without it. */
function fakeCli(form) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fakecli-'));
  const script = path.join(dir, 'dotnet');
  fs.writeFileSync(
    script,
    `#!/usr/bin/env node
const args = process.argv.slice(2);
require('fs').appendFileSync(require('path').join(process.cwd(), 'cli.log'), args.join(' ') + '\\n');
const hasCloud = args[1] === 'cloud';
if (${JSON.stringify(form)} === 'plain' && hasCloud) { console.error("Unrecognized command or argument 'cloud'."); process.exit(1); }
if (${JSON.stringify(form)} === 'cloud' && !hasCloud && ['project', 'login'].includes(args[1])) { console.error("Unrecognized command or argument '" + args[1] + "'."); process.exit(1); }
const a = args.join(' ');
if (a.includes('--help')) console.log('Usage: sitecore cloud [command]');
else if (a.includes('project list')) console.log('[{"id":"p1","name":"Fabrikam"}]');
else if (a.includes('environment list')) console.log(JSON.stringify([{ id: 'e1', name: 'firstsite', host: '${BIZ}' }]));
else if (a.includes('environment connect')) {
  const f = '.sitecore/user.json'; const u = JSON.parse(require('fs').readFileSync(f, 'utf8'));
  u.endpoints.biz = { ref: 'xmCloud', allowWrite: false, host: 'https://${BIZ}' };
  require('fs').writeFileSync(f, JSON.stringify(u));
}
`,
  );
  fs.chmodSync(script, 0o755);
  return script;
}

function project({ token = BIZ_TOKEN } = {}) {
  const dir = tempProject();
  const f = path.join(dir, '.sitecore', 'user.json');
  const uj = JSON.parse(fs.readFileSync(f, 'utf8'));
  uj.endpoints.xmCloud.accessToken = token;
  uj.endpoints.dev = { ref: 'xmCloud', host: CONTOSO };
  fs.writeFileSync(f, JSON.stringify(uj));
  return dir;
}

test('commands work with the newer CLI that has no "cloud" keyword, and hints follow it', async () => {
  const root = project();
  const dotnet = fakeCli('plain');
  assert.deepEqual(await listProjects(root, { dotnet }), [{ id: 'p1', name: 'Fabrikam' }]);
  assert.equal(loginCommand(root), 'dotnet sitecore login');
  assert.equal(logoutCommand(root), 'dotnet sitecore logout');
  await listEnvironments(root, 'p1', { dotnet });
  await connectEnvironment(root, 'e1', { dotnet });
  const log = fs.readFileSync(path.join(root, 'cli.log'), 'utf8').trim().split('\n');
  assert.deepEqual(
    log,
    [
      'sitecore cloud project list --json',
      'sitecore project list --json',
      'sitecore environment list --project-id p1 --json',
      'sitecore environment connect --environment-id e1',
    ],
    'tries "cloud" once, then remembers the form for this project',
  );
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
  assert.equal(hostOrgKey(CONTOSO), 'contosomotor');
  assert.equal(hostOrgKey(BIZ), 'fabrikampar');
  assert.equal(hostOrgKey('https://xmcloudcm.localhost'), null);
  assert.deepEqual(tokenOrg(BIZ_TOKEN), { id: 'org_123', name: 'Fabrikam Partners' });
  assert.deepEqual(tokenOrg('not-a-jwt'), { id: null, name: null });
  assert.equal(orgMismatch(CONTOSO, { orgHosts: [BIZ] }), true);
  assert.equal(orgMismatch(BIZ, { orgHosts: [BIZ] }), false);
  assert.equal(orgMismatch(CONTOSO, { org: { name: 'Fabrikam Partners' } }), true);
  assert.equal(orgMismatch(CONTOSO, { org: { name: 'Contoso Motors' } }), false);
  assert.equal(orgMismatch(CONTOSO, {}), null, 'nothing to compare');
});

function hostWith(sites, platformExtra = {}, factoriesExtra = {}) {
  return createHost(
    {
      settings: { get: () => ({}), set: (x) => x },
      secrets: { get: async () => null, set: async () => {} },
      send: () => {},
      ...platformExtra,
    },
    {
      createSourceClient: (p, name) => ({
        endpoint: `${CONTOSO}/sitecore/api/authoring/graphql/v1/`,
        tokenProvider: { mode: 'cli', getToken: async () => BIZ_TOKEN },
        listSites: async () => sites,
        getItemWithChildren: async () => ({ path: '/sitecore/content', children: [] }),
        name,
      }),
      ...factoriesExtra,
    },
  );
}

test('"Connected · 0 site(s)" explains the organization mismatch and offers the right login', async () => {
  const root = project();
  const host = hostWith([]);
  await host.handle('project:open', { root });
  const r = await host.handle('source:connect', { source: 'dev' });
  assert.equal(r.ok, true);
  const d = r.data.diagnosis;
  assert.equal(d.mismatch, true);
  assert.equal(d.envKey, 'contosomotor');
  assert.equal(d.title, 'No sites visible in dev');
  assert.equal(d.detail, "You're logged in to Fabrikam Partners; dev belongs to a different one.");
  assert.match(d.fix, /pick the organization that owns dev/);

  const ok = await hostWith([{ name: 'a', rootPath: '/sitecore/content/a' }]).handle('project:open', { root });
  assert.equal(ok.ok, true);
});

const tick = () => new Promise((r) => setTimeout(r, 20));

test('login runs in the project folder; the UI gets the code, then "done", without a terminal', async () => {
  const root = project();
  const events = [];
  let ran = null;
  const host = hostWith(
    [],
    {
      send: (ch, p) => {
        if (p && p.type === 'login') events.push(p);
      },
    },
    {
      runLogin: async (r, o) => {
        ran = { r, switchOrg: o.switchOrg };
        o.onPrompt({ code: 'QZRC-ZXBF', url: 'https://auth.sitecorecloud.io/activate?user_code=QZRC-ZXBF' });
      },
    },
  );
  await host.handle('project:open', { root });
  const res = await host.handle('login:start', { switchOrg: true });
  assert.equal(res.ok, true);
  assert.equal(res.data.started, true);
  await tick();
  assert.deepEqual(ran, { r: root, switchOrg: true });
  assert.deepEqual(
    events.map((e) => e.state),
    ['starting', 'waiting', 'done'],
  );
  assert.equal(events[1].code, 'QZRC-ZXBF');
});

test('a failed or cancelled login is reported, and a second click while waiting does not start another', async () => {
  const root = project();
  const events = [];
  let starts = 0;
  const host = hostWith(
    [],
    {
      send: (ch, p) => {
        if (p && p.type === 'login') events.push(p);
      },
    },
    {
      runLogin: (r, o) => {
        starts++;
        return new Promise((_res, rej) =>
          o.signal.addEventListener('abort', () => {
            const e = new Error('Cancelled');
            e.name = 'CancelledError';
            rej(e);
          }),
        );
      },
    },
  );
  await host.handle('project:open', { root });
  await host.handle('login:start');
  const again = await host.handle('login:start');
  assert.equal(again.data.running, true);
  assert.equal(starts, 1);
  await host.handle('login:cancel');
  await tick();
  assert.equal(events.at(-1).state, 'cancelled');

  const failing = hostWith(
    [],
    {
      send: (ch, p) => {
        if (p && p.type === 'login') events.push(p);
      },
    },
    {
      runLogin: async () => {
        throw new Error("Login didn't finish: expired_token");
      },
    },
  );
  await failing.handle('project:open', { root });
  await failing.handle('login:start');
  await tick();
  assert.deepEqual([events.at(-1).state, events.at(-1).message], ['failed', "Login didn't finish: expired_token"]);
});

test('runLogin: logout first when switching organization, picks up the device code, explains failures', async () => {
  const calls = [];
  const prompts = [];
  const run = async (args, o) => {
    calls.push({ args: args.join(' '), cwd: o.cwd, idle: o.idleMs });
    if (args.includes('login')) {
      o.onLine('[DeviceLogin] User Code : wbqr-bfnw', 'out');
      o.onLine('[DeviceLogin] Authentication url : https://auth.sitecorecloud.io/activate?user_code=WBQR-BFNW', 'out');
      o.onLine('[DeviceLogin] Authorization pending. Waiting.', 'out');
    }
  };
  await runLogin('/p', { switchOrg: true, run, onPrompt: (p) => prompts.push(p) });
  assert.deepEqual(
    calls.map((c) => c.args.replace(/^sitecore (cloud )?/, '')),
    ['logout', 'login'],
  );
  assert.ok(calls.every((c) => c.cwd === '/p' && c.idle >= 15 * 60 * 1000));
  assert.deepEqual(prompts.at(-1), {
    code: 'WBQR-BFNW',
    url: 'https://auth.sitecorecloud.io/activate?user_code=WBQR-BFNW',
  });

  const bad = async (args, o) => {
    o.onLine('[DeviceLogin] Error: expired_token', 'err');
    throw new Error('exit 1');
  };
  await assert.rejects(runLogin('/p', { run: bad }), /Login didn't finish: Error: expired_token/);
  assert.deepEqual(parseLoginLine('see https://example.com'), {});
});

test('login:open only opens Sitecore sign-in pages', async () => {
  const opened = [];
  const host = hostWith([], { openExternal: async (u) => opened.push(u) });
  assert.equal(
    (await host.handle('login:open', { url: 'https://auth.sitecorecloud.io/activate?user_code=X' })).ok,
    true,
  );
  assert.equal((await host.handle('login:open', { url: 'https://evil.example/x' })).ok, false);
  assert.deepEqual(opened, ['https://auth.sitecorecloud.io/activate?user_code=X']);
});

test('Check setup flags a login for another organization', async () => {
  const p = loadProject(project());
  const r = await runHealthCheck({
    project: p,
    source: 'dev',
    target: 'local',
    exec: async () => ({ code: 1, missing: true, stdout: '', stderr: '' }),
    cli: async (args) =>
      args.includes('--version')
        ? '6.0.23'
        : 'Sitecore.DevEx.Extensibility.Serialization\nSitecore.DevEx.Extensibility.XMCloud',
    fetchLocal: async () => ({ status: 200 }),
  });
  const login = r.checks.find((c) => c.id === 'login');
  assert.equal(login.status, 'warn');
  assert.match(
    login.detail,
    /Signed in to "Fabrikam Partners", but "dev" \(contosomotor…\) looks like it belongs to a different organization/,
  );
  assert.match(login.fix, /pick the organization that owns "dev"/);
});
