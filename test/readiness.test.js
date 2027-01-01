'use strict';

// Sites for non-admins, the local CM preflight, the silence watchdog, and endpoints a CLI login drops.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-fixes-'));
const { AuthoringClient } = require('../src/core/graphql');
const { preflightLocal } = require('../src/core/preflight');
const { runCliOnce } = require('../src/core/workspace');
const { guardUserJson } = require('../src/core/userJsonGuard');
const { loadProject } = require('../src/core/project');
const { createHost } = require('../src/host/handlers');
const { tempProject } = require('./helpers');

/** An Authoring API where the "sites" query is refused (non-admin) but items are readable. */
function nonAdminClient(tree) {
  const c = new AuthoringClient({
    host: 'https://xmc-a-b-c.sitecorecloud.io',
    tokenProvider: { getToken: async () => 't' },
  });
  c.query = async (q) => {
    if (/\{ sites \{/.test(q)) {
      const e = new Error('Access denied: you need the Organization Admin role');
      e.graphqlErrors = [{ message: 'denied' }];
      throw e;
    }
    const p = /path: "([^"]+)"/.exec(q)[1];
    const node = tree[p];
    if (!node) return { item: null };
    const shape = (x) => ({
      itemId: x.id,
      name: x.path.split('/').pop(),
      path: x.path,
      hasChildren: true,
      template: { name: x.template, templateId: '00000000-0000-0000-0000-000000000001' },
    });
    return { item: { ...shape(node), children: { nodes: (node.children || []).map((k) => shape(tree[k])) } } };
  };
  return c;
}

test('non-admins still see their sites: found in the content tree when the sites query is refused', async () => {
  const T = (id, p, template, children = []) => ({ id, path: p, template, children });
  const tree = {
    '/sitecore/content': T('10000000-0000-0000-0000-000000000000', '/sitecore/content', 'Main section', [
      '/sitecore/content/contoso-world',
      '/sitecore/content/Home',
    ]),
    '/sitecore/content/Home': T('20000000-0000-0000-0000-000000000000', '/sitecore/content/Home', 'Sample Item'),
    '/sitecore/content/contoso-world': T(
      '30000000-0000-0000-0000-000000000000',
      '/sitecore/content/contoso-world',
      'Headless Tenant',
      ['/sitecore/content/contoso-world/emea', '/sitecore/content/contoso-world/Regions'],
    ),
    '/sitecore/content/contoso-world/emea': T(
      '40000000-0000-0000-0000-000000000000',
      '/sitecore/content/contoso-world/emea',
      'Headless Site',
    ),
    '/sitecore/content/contoso-world/Regions': T(
      '50000000-0000-0000-0000-000000000000',
      '/sitecore/content/contoso-world/Regions',
      'Site Folder',
      ['/sitecore/content/contoso-world/Regions/europe'],
    ),
    '/sitecore/content/contoso-world/Regions/europe': T(
      '60000000-0000-0000-0000-000000000000',
      '/sitecore/content/contoso-world/Regions/europe',
      'Headless Site',
    ),
  };
  const sites = await nonAdminClient(tree).listSites();
  assert.deepEqual(
    sites.map((s) => s.rootPath),
    ['/sitecore/content/contoso-world/emea', '/sitecore/content/contoso-world/Regions/europe'],
  );
  assert.equal(sites[0].name, 'emea');
  assert.ok(sites.every((s) => s.fromTree));
});

const fetchDown = async () => {
  const e = new Error('fetch failed');
  e.cause = { code: 'ECONNREFUSED' };
  throw e;
};
const dockerOff = async () => ({
  code: 1,
  stdout: '',
  stderr: 'error during connect: The system cannot find the file specified.',
});

test('preflight: Docker stopped, containers down, CM starting, read-only endpoint, untrusted certificate', async () => {
  const project = loadProject(tempProject());
  let p = await preflightLocal({ project, target: 'local', fetchLocal: fetchDown, exec: dockerOff });
  assert.equal(p[0].id, 'docker-down');
  assert.equal(p[0].title, "Docker isn't running");
  assert.match(p[0].fix, /Start Docker Desktop/);
  assert.equal(p[0].cmd, '.\\up.ps1');
  assert.ok(p[0].title.length <= 40 && p[0].fix.length <= 80, 'short enough to read at a glance');

  p = await preflightLocal({
    project,
    target: 'local',
    fetchLocal: fetchDown,
    exec: async () => ({ code: 0, stdout: 'proj-traefik-1\ttraefik:v2\tUp\n', stderr: '' }),
  });
  assert.equal(p[0].title, "Your containers aren't running");
  p = await preflightLocal({
    project,
    target: 'local',
    fetchLocal: fetchDown,
    exec: async () => ({
      code: 0,
      stdout: 'proj-cm-1\tproj-xmcloud-cm:latest\tUp 20 seconds (health: starting)\n',
      stderr: '',
    }),
  });
  assert.equal(p[0].title, 'Local CM is still starting');
  p = await preflightLocal({ project, target: 'local', fetchLocal: async () => ({ status: 503 }) });
  assert.equal(p[0].id, 'cm-starting');
  p = await preflightLocal({
    project,
    target: 'local',
    fetchLocal: async () => {
      const e = new Error('cert');
      e.code = 'LOCAL_CERT_UNTRUSTED';
      throw e;
    },
  });
  assert.equal(p[0].id, 'certificate');
  assert.deepEqual(await preflightLocal({ project, target: 'local', fetchLocal: async () => ({ status: 200 }) }), []);

  const f = path.join(project.root, '.sitecore', 'user.json');
  const uj = JSON.parse(fs.readFileSync(f, 'utf8'));
  delete uj.endpoints.local.allowWrite;
  fs.writeFileSync(f, JSON.stringify(uj));
  p = await preflightLocal({
    project: loadProject(project.root),
    target: 'local',
    fetchLocal: async () => ({ status: 200 }),
  });
  assert.equal(p[0].id, 'allow-write');
  assert.match(p[0].cmd, /--allow-write true -n local/);
});

test('the host refuses to plan when the local CM is down, and says why', async () => {
  const root = tempProject();
  const host = createHost(
    {
      settings: { get: () => ({}), set: (x) => x },
      secrets: { get: async () => null, set: async () => {} },
      send: () => {},
    },
    {
      createSourceClient: () => ({ listSites: async () => [{ name: 's', rootPath: '/sitecore/content/s' }] }),
      preflightLocal: async () => [
        {
          id: 'cm-down',
          message: 'Your local CM is not answering. Docker is not running.',
          fix: 'Start Docker Desktop.',
        },
      ],
    },
  );
  await host.handle('project:open', { root });
  await host.handle('source:connect', { source: 'prod' });
  const r = await host.handle('sync:plan', { profile: { source: 'prod', target: 'local', selections: [] } });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PREFLIGHT');
  assert.match(r.error, /Docker is not running\. Start Docker Desktop\./);
  const pf = await host.handle('preflight:run', { target: 'local' });
  assert.equal(pf.data.problems[0].id, 'cm-down');
});

function silentScript(ms) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'silent-'));
  const f = path.join(dir, 'fake');
  fs.writeFileSync(f, `#!/usr/bin/env node\nsetTimeout(() => { console.log('done'); }, ${ms});\n`);
  fs.chmodSync(f, 0o755);
  return f;
}

test('silence watchdog: keeps waiting while the CM answers, stops at once when it does not', async () => {
  const lines = [];
  await runCliOnce(['sitecore', 'ser', 'push'], {
    dotnet: silentScript(1500),
    cwd: os.tmpdir(),
    idleMs: 300,
    maxIdleMs: 60000,
    probe: { label: 'the local CM (xmcloudcm.localhost)', check: async () => true },
    onLine: (l) => lines.push(l),
  });
  assert.ok(lines.some((l) => /still answers, so it is still working/.test(l)));
  await assert.rejects(
    runCliOnce(['sitecore', 'ser', 'push'], {
      dotnet: silentScript(20000),
      cwd: os.tmpdir(),
      idleMs: 300,
      probe: { label: 'the local CM (xmcloudcm.localhost)', check: async () => false },
    }),
    (e) =>
      e.idle &&
      /The local CM \(xmcloudcm\.localhost\) stopped answering while "sitecore ser push" was running/.test(e.message) &&
      /Docker/.test(e.message),
  );
});

test('a CLI login that drops environments from user.json gets them back; a manual edit does not', () => {
  const root = tempProject();
  const f = path.join(root, '.sitecore', 'user.json');
  const uj = JSON.parse(fs.readFileSync(f, 'utf8'));
  uj.endpoints.dev = { ref: 'xmCloud', host: 'https://xmc-a-b-dev.sitecorecloud.io', accessToken: 'stale' };
  fs.writeFileSync(f, JSON.stringify(uj));
  assert.deepEqual(guardUserJson(root).restored, [], 'first look: just remembers');

  // logout + login: new tokens, and only the login endpoint is left
  fs.writeFileSync(
    f,
    JSON.stringify({
      endpoints: {
        xmCloud: {
          authority: 'https://auth.sitecorecloud.io',
          clientId: 'cli',
          accessToken: 'new',
          refreshToken: 'r2',
        },
      },
    }),
  );
  const g = guardUserJson(root);
  assert.deepEqual(g.restored.sort(), ['dev', 'local', 'prod']);
  const after = JSON.parse(fs.readFileSync(f, 'utf8'));
  assert.equal(after.endpoints.xmCloud.refreshToken, 'r2', 'the new login is kept');
  assert.equal(after.endpoints.dev.host, 'https://xmc-a-b-dev.sitecorecloud.io');
  assert.equal(after.endpoints.dev.accessToken, undefined, 'restored without stale tokens, so the new login is used');
  assert.equal(after.endpoints.local.allowWrite, true);

  // a manual removal without a new login stays removed
  delete after.endpoints.prod;
  fs.writeFileSync(f, JSON.stringify(after));
  assert.deepEqual(guardUserJson(root).restored, []);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).endpoints.prod, undefined);
});

test('the host reports restored endpoints and who is logged in, for the UI to refresh', async () => {
  const root = tempProject();
  const host = createHost(
    {
      settings: { get: () => ({}), set: (x) => x },
      secrets: { get: async () => null, set: async () => {} },
      send: () => {},
    },
    {},
  );
  const first = await host.handle('project:open', { root });
  assert.deepEqual(first.data.restoredEndpoints, []);
  const f = path.join(root, '.sitecore', 'user.json');
  const tok = `x.${Buffer.from(JSON.stringify({ sub: 'user-2', 'https://auth.sitecorecloud.io/claims/org_id': 'org_b' })).toString('base64url')}.y`;
  fs.writeFileSync(
    f,
    JSON.stringify({
      endpoints: {
        xmCloud: { authority: 'https://auth.sitecorecloud.io', clientId: 'cli', accessToken: tok, refreshToken: 'r9' },
      },
    }),
  );
  const r = await host.handle('project:reload');
  assert.deepEqual(r.data.restoredEndpoints.sort(), ['local', 'prod']);
  assert.equal(r.data.loginId, 'user-2|org_b');
  assert.ok(r.data.endpoints.some((e) => e.name === 'prod'));
});
