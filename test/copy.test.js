'use strict';

// Copy to a cloud environment: the Content Transfer API (source -> target) and the Item
// Transfer API (import), against a fake of both that checks the protocol step by step.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-copy-'));
const { loadProject } = require('../src/core/project');
const { TransferApi, planToTrees, copyBetweenEnvironments } = require('../src/core/transfer');
const { executeCopy, isCloudTarget, looksLikeProduction } = require('../src/core/copy');
const { createHost } = require('../src/host/handlers');
const { tempProject } = require('./helpers');

const SRC = 'https://xmc-acme-dev.sitecorecloud.io';
const TGT = 'https://xmc-acme-qa.sitecorecloud.io';
const jwt = `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.y`;

/** Fake SitecoreAI environments. Options: failImportOnce, authFail ('target'), chunks per set. */
function fakeCloud({
  failImportOnce = false,
  authFail = null,
  expireFirst = false,
  chunkCount = 3,
  validationErrors = [],
} = {}) {
  const calls = [];
  const state = {
    transfers: new Map(),
    saved: new Map(),
    raif: new Set(),
    imports: new Map(),
    deleted: [],
    blobsDeleted: [],
    polls: 0,
    importPolls: 0,
    failedOnce: false,
    expired: expireFirst,
  };
  const res = (status, body = '', headers = {}) => ({
    status,
    ok: status >= 200 && status < 300,
    statusText: String(status),
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
    arrayBuffer: async () => {
      const b = Buffer.from(body);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
    },
  });
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    const env = u.origin === SRC ? 'source' : u.origin === TGT ? 'target' : 'other';
    const method = opts.method || 'GET';
    calls.push(`${env} ${method} ${u.pathname}${u.search}`);
    if (state.expired) {
      state.expired = false;
      return res(401);
    }
    if (authFail === env) return res(403, 'Forbidden');
    const p = u.pathname;
    let m;
    if (env === 'source' && method === 'POST' && p === '/sitecore/api/content/transfer/v1/transfers') {
      const body = JSON.parse(opts.body);
      state.transfers.set(body.TransferId, body);
      return res(202);
    }
    if (env === 'source' && (m = /^\/sitecore\/api\/content\/transfer\/v1\/transfers\/([^/]+)\/status$/.exec(p))) {
      state.polls++;
      if (state.polls < 2) return res(200, { State: 'Running', ChunkSetsMetadata: [] });
      return res(200, {
        State: 'Completed',
        ChunkSetsMetadata: [{ ChunkSetId: 'set-1', ChunkCount: chunkCount, TotalItemCount: 12 }],
      });
    }
    if (env === 'source' && method === 'GET' && (m = /chunksets\/([^/]+)\/chunks\/(\d+)$/.exec(p))) {
      const n = Number(m[2]);
      if (n === chunkCount - 1 && chunkCount > 2) return res(400, 'no processed items');
      return res(200, `bytes-${n}`, {
        'content-disposition': `attachment; filename=chunk${n}.bin; IsMedia=${n === 1 ? 'true' : 'false'}; ItemsProcessed=6; ItemsSkipped=${n === 0 ? 1 : 0}`,
      });
    }
    if (env === 'target' && method === 'PUT' && (m = /chunksets\/([^/]+)\/chunks\/(\d+)$/.exec(p))) {
      assert.equal(opts.headers['Content-Type'], 'application/octet-stream');
      assert.equal(String(opts.body), `bytes-${m[2]}`, 'bytes are forwarded unchanged');
      assert.equal(u.searchParams.get('isMedia'), m[2] === '1' ? 'true' : 'false', 'IsMedia is passed through');
      state.saved.set(m[2], true);
      return res(201);
    }
    if (
      env === 'target' &&
      method === 'POST' &&
      (m = /^\/sitecore\/api\/content\/transfer\/v1\/transfers\/([^/]+)\/chunksets\/([^/]+)\/complete$/.exec(p))
    ) {
      const name = `content-transfer-${m[1]}.raif`;
      state.raif.add(name);
      return res(200, { ContentTransferFileName: name });
    }
    if (env === 'source' && method === 'DELETE' && (m = /transfers\/([^/]+)$/.exec(p))) {
      state.deleted.push(m[1]);
      return res(202);
    }
    if (
      env === 'target' &&
      method === 'POST' &&
      p === '/sitecore/shell/api/v3/ItemsTransfer/transfers/databases/master/sources'
    ) {
      const blob = u.searchParams.get('blobName');
      assert.ok(state.raif.has(blob), 'imports the file the upload produced');
      state.imports.set('imp-1', { blob });
      return res(202, '', { location: `${TGT}/sitecore/shell/api/v3/ItemsTransfer/transfers/imp-1` });
    }
    if (env === 'target' && method === 'GET' && (m = /ItemsTransfer\/transfers\/([^/]+)$/.exec(p))) {
      state.importPolls++;
      if (failImportOnce && !state.failedOnce) {
        state.failedOnce = true;
        return res(200, {
          Id: m[1],
          SourceName: [...state.raif][0],
          TransferState: 'Failed',
          ValidationErrors: ['Database lock'],
        });
      }
      if (state.importPolls < 2)
        return res(200, { Id: m[1], TransferState: 'InProgress', TotalItemsCount: 12, TransferredItemsCount: 5 });
      return res(200, {
        Id: m[1],
        TransferState: 'Finished',
        TotalItemsCount: 12,
        TransferredItemsCount: 12,
        ValidationErrors: validationErrors,
      });
    }
    if (env === 'target' && method === 'PUT' && /ItemsTransfer\/transfers\/databases\/master\/sources\//.test(p))
      return res(202, '', { location: `${TGT}/sitecore/shell/api/v3/ItemsTransfer/transfers/imp-2` });
    if (env === 'target' && method === 'DELETE' && (m = /ItemsTransfer\/sources\/blobs\/(.+)$/.exec(p))) {
      state.blobsDeleted.push(decodeURIComponent(m[1]));
      return res(200);
    }
    return res(404, `no route ${method} ${p}`);
  };
  return { fetchImpl, calls, state };
}

const tokens = () => ({ getToken: async () => 'token' });
const apis = (cloud) => ({
  source: new TransferApi({ host: SRC, label: 'source', tokenProvider: tokens(), fetchImpl: cloud.fetchImpl }),
  target: new TransferApi({ host: TGT, label: 'target', tokenProvider: tokens(), fetchImpl: cloud.fetchImpl }),
});
const trees = [
  { ItemPath: '/sitecore/content/Acme/Home', Scope: 'ItemAndDescendants', MergeStrategy: 'OverrideExistingItem' },
];
const fast = { pollMs: 1, sleep: async () => {} };

test('copies end to end: export, chunk relay, import, cleanup on both sides', async () => {
  const cloud = fakeCloud();
  const events = [];
  const r = await copyBetweenEnvironments({ ...apis(cloud), trees, onEvent: (e) => events.push(e), ...fast });
  const created = [...cloud.state.transfers.values()][0];
  assert.deepEqual(created.Configuration, { Database: 'master', DataTrees: trees });
  assert.match(created.TransferId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.deepEqual([...cloud.state.saved.keys()].sort(), ['0', '1'], 'the empty chunk (400) is not uploaded');
  assert.deepEqual(r.files, [`content-transfer-${created.TransferId}.raif`]);
  assert.deepEqual(cloud.state.deleted, [created.TransferId], 'the export is deleted in the source');
  assert.deepEqual(cloud.state.blobsDeleted, r.files, 'the .raif file is deleted in the target');
  assert.equal(r.exported, 12);
  assert.equal(r.transferred, 12);
  const steps = events.filter((e) => e.type === 'step' && e.status === 'done').map((e) => e.id);
  assert.deepEqual(steps, ['pull', 'check', 'push']);
  assert.ok(events.some((e) => e.type === 'log' && /1 item\(s\) were skipped by the export/.test(e.message)));
  // Order: complete only after every chunk was saved.
  const completeAt = cloud.calls.findIndex((c) => /complete$/.test(c));
  const lastPut = cloud.calls
    .map((c, i) => (/^target PUT .*chunks/.test(c) ? i : -1))
    .filter((i) => i >= 0)
    .pop();
  assert.ok(completeAt > lastPut);
});

test('a failed import is retried once; an expired token is renewed once', async () => {
  const cloud = fakeCloud({ failImportOnce: true, expireFirst: true });
  const r = await copyBetweenEnvironments({ ...apis(cloud), trees, ...fast });
  assert.equal(r.transferred, 12);
  assert.ok(
    cloud.calls.some((c) =>
      /^target PUT \/sitecore\/shell\/api\/v3\/ItemsTransfer\/transfers\/databases\/master\/sources\//.test(c),
    ),
    'retried',
  );
  assert.equal(
    cloud.calls.filter((c) => c === 'source POST /sitecore/api/content/transfer/v1/transfers').length,
    2,
    'the 401 request was sent again with a fresh token',
  );
});

test('no permission: a clear message, and the export is still cleaned up', async () => {
  const cloud = fakeCloud({ authFail: 'target' });
  await assert.rejects(
    copyBetweenEnvironments({ ...apis(cloud), trees, ...fast }),
    (e) => e.code === 'TRANSFER_AUTH' && /Organization Admin or Owner/.test(e.message) && /Automation/.test(e.message),
  );
  assert.equal(cloud.state.deleted.length, 1, 'export deleted even though the upload failed');
});

test('plan to data trees: keep-existing for definitions and parents, children expanded, never OverrideExistingTree', async () => {
  const planned = {
    plan: {
      includes: [
        {
          path: '/sitecore/templates/Project/Acme/Page',
          scope: 'ItemAndDescendants',
          allowedPushOperations: 'CreateOnly',
          kind: 'template',
        },
        { path: '/sitecore/content/Acme', scope: 'SingleItem', allowedPushOperations: 'CreateOnly', kind: 'ancestor' },
        {
          path: '/sitecore/content/Acme/Home',
          scope: 'ItemAndChildren',
          allowedPushOperations: 'CreateAndUpdate',
          kind: 'selection',
        },
        {
          path: '/sitecore/media library/Acme/hero',
          scope: 'SingleItem',
          allowedPushOperations: 'CreateAndUpdate',
          kind: 'media',
        },
      ],
    },
  };
  const client = {
    getItemWithChildren: async ({ path: p }) => ({
      path: p,
      children: [{ path: `${p}/About` }, { path: `${p}/Products` }],
    }),
  };
  const t = await planToTrees(planned, { client });
  assert.deepEqual(t, [
    {
      ItemPath: '/sitecore/templates/Project/Acme/Page',
      Scope: 'ItemAndDescendants',
      MergeStrategy: 'KeepExistingItem',
    },
    { ItemPath: '/sitecore/content/Acme', Scope: 'SingleItem', MergeStrategy: 'KeepExistingItem' },
    { ItemPath: '/sitecore/content/Acme/Home', Scope: 'SingleItem', MergeStrategy: 'OverrideExistingItem' },
    { ItemPath: '/sitecore/content/Acme/Home/About', Scope: 'SingleItem', MergeStrategy: 'OverrideExistingItem' },
    { ItemPath: '/sitecore/content/Acme/Home/Products', Scope: 'SingleItem', MergeStrategy: 'OverrideExistingItem' },
    { ItemPath: '/sitecore/media library/Acme/hero', Scope: 'SingleItem', MergeStrategy: 'OverrideExistingItem' },
  ]);
  assert.ok(!JSON.stringify(t).includes('OverrideExistingTree'));
});

function copyProject() {
  const dir = tempProject();
  const uj = JSON.parse(fs.readFileSync(path.join(dir, '.sitecore', 'user.json'), 'utf8'));
  uj.endpoints.xmCloud.accessToken = jwt;
  uj.endpoints.dev = { ref: 'XMCloud', host: SRC };
  uj.endpoints['qa'] = { ref: 'XMCloud', host: TGT };
  uj.endpoints['prod-eu'] = { ref: 'XMCloud', host: 'https://xmc-acme-prodeu.sitecorecloud.io' };
  fs.writeFileSync(path.join(dir, '.sitecore', 'user.json'), JSON.stringify(uj));
  return loadProject(dir);
}

test('executeCopy writes a copy report; cloud targets and production names are recognised', async () => {
  const project = copyProject();
  assert.equal(isCloudTarget(project, 'qa'), true);
  assert.equal(isCloudTarget(project, 'local'), false);
  assert.equal(isCloudTarget(project, 'xmCloud'), false, 'the login endpoint is not an environment');
  assert.equal(looksLikeProduction('prod-eu'), true);
  assert.equal(looksLikeProduction('qa', TGT), false);
  assert.equal(looksLikeProduction('product-team'), false);

  const cloud = fakeCloud({ validationErrors: ['Item /sitecore/content/Acme/Home/Old has an invalid template'] });
  const planned = {
    mode: 'full',
    alreadyLocal: 4,
    plan: {
      includes: [
        {
          path: '/sitecore/content/Acme/Home',
          scope: 'ItemAndDescendants',
          allowedPushOperations: 'CreateAndUpdate',
          kind: 'selection',
        },
      ],
    },
  };
  const profile = { name: 'Home', source: 'dev', target: 'qa', selections: [] };
  const r = await executeCopy(project, profile, planned, {
    client: { tokenProvider: tokens() },
    fetchImpl: cloud.fetchImpl,
    transferOptions: fast,
  });
  assert.equal(r.copied, 12);
  assert.equal(r.report.kind, 'copy');
  assert.equal(r.report.counts.imported, 12);
  assert.equal(r.report.counts.alreadyInTarget, 4);
  const v = r.report.issues.find((i) => i.type === 'copy-validation');
  assert.equal(v.path, '/sitecore/content/Acme/Home/Old');
  await assert.rejects(
    executeCopy(project, { ...profile, target: 'local' }, planned, { fetchImpl: cloud.fetchImpl }),
    /not a cloud environment/,
  );
});

test('the host only copies to a cloud environment when the target is named back', async () => {
  const project = copyProject();
  let copied = null;
  const host = createHost(
    {
      settings: { get: () => ({}), set: (x) => x },
      secrets: { get: async () => null, set: async () => {} },
      send: () => {},
    },
    {
      createSourceClient: () => ({ listSites: async () => [], tokenProvider: tokens() }),
      executeCopy: async (p, profile) => {
        copied = profile.target;
        return { copied: 3, report: {} };
      },
    },
  );
  await host.handle('project:open', { root: project.root });
  await host.handle('source:connect', { source: 'dev' });
  const profile = {
    name: 'x',
    source: 'dev',
    target: 'qa',
    selections: [{ id: '1', path: '/sitecore/content/A', scope: 'SingleItem' }],
  };
  host.session.planned = { plan: { includes: [] } };
  host.session.plannedFor = JSON.stringify(profile);
  const no = await host.handle('sync:run', { profile });
  assert.equal(no.ok, false);
  assert.match(no.error, /needs your confirmation/);
  const dry = await host.handle('sync:run', { profile, dryRun: true, confirm: 'qa' });
  assert.equal(dry.ok, false);
  assert.match(dry.error, /Dry run is for local syncs/);
  const yes = await host.handle('sync:run', { profile, confirm: 'qa' });
  assert.equal(yes.ok, true);
  assert.equal(copied, 'qa');
  assert.equal(yes.data.copy, true);
  const info = await host.handle('project:reload');
  assert.equal(info.data.endpoints.find((e) => e.name === 'prod-eu').looksProd, true);
});
