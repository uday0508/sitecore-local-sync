'use strict';

// The DevSync MCP server, driven by a real MCP client over an in-memory transport,
// with the real engine against the fake Authoring API and the SCS simulator.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-mcp-'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createDevSyncMcpServer } = require('../src/mcp/server');
const { fakeClient, sampleTree, tempProject, scsSim, withFolders, G } = require('./helpers');

const SYSTEM = [
  { id: G(199), path: '/sitecore/templates/System/Templates/Standard template' },
  { id: G(198), path: '/sitecore/templates/System/Templates/Folder' },
  { id: G(196), path: '/sitecore/templates/System/Templates/Template' },
];
const local = () => [
  ...SYSTEM,
  { id: G(104), path: '/sitecore/templates/Foundation/Tenant' },
  { id: G(1), path: '/sitecore/content/Tenant', template: G(104) },
  { id: G(2), path: '/sitecore/content/Tenant/Site', template: G(104) },
];

async function connect(extra = {}) {
  const dir = tempProject();
  const items = withFolders([
    ...sampleTree(),
    { id: G(198), path: '/sitecore/templates/System/Templates/Folder' },
  ]).filter((v, i, a) => a.findIndex((x) => x.id === v.id) === i);
  const sim = scsSim({ cloud: items, local: local() });
  const server = createDevSyncMcpServer({
    projectRoot: dir,
    dotnet: sim.dotnet,
    factories: {
      createSourceClient: () => fakeClient(items),
      createLocalClient: () => sim.api,
      preflightLocal: async () => [],
      ...extra,
    },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const callText = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return { ...r, text: r.content.map((c) => c.text).join('\n') };
  };
  return { client, sim, callText, dir };
}

test('lists its tools, with read-only hints on everything but the sync', async () => {
  const { client } = await connect();
  const { tools } = await client.listTools();
  const by = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(Object.keys(by).sort(), [
    'devsync_browse',
    'devsync_check_setup',
    'devsync_last_report',
    'devsync_preview',
    'devsync_status',
    'devsync_sync_to_local',
  ]);
  for (const n of ['devsync_status', 'devsync_browse', 'devsync_preview', 'devsync_check_setup', 'devsync_last_report'])
    assert.equal(by[n].annotations.readOnlyHint, true, n);
  assert.equal(by.devsync_sync_to_local.annotations.readOnlyHint, false);
  assert.ok(!tools.some((t) => /copy|cloud/i.test(t.name)), 'no tool writes to the cloud');
});

test('status, browse and preview', async () => {
  const { callText } = await connect();
  const s = await callText('devsync_status');
  assert.match(s.text, /prod \(cloud\)/);
  assert.match(s.text, /local \(local CM\)/);
  const b = await callText('devsync_browse', { path: '/sitecore/content/Tenant/Site/Home' });
  assert.match(b.text, /\/sitecore\/content\/Tenant\/Site\/Home\/About/);
  const p = await callText('devsync_preview', { items: [{ path: '/sitecore/content/Tenant/Site/Home' }] });
  assert.ok(!p.isError, p.text);
  assert.match(p.text, /\[selection\] \/sitecore\/content\/Tenant\/Site\/Home \(ItemAndDescendants\)/);
  const missing = await callText('devsync_preview', { items: [{ path: '/sitecore/content/Nope' }] });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /Not found in prod/);
});

test('syncs to the local CM, and refuses a cloud target', async () => {
  const { callText, sim } = await connect();
  const r = await callText('devsync_sync_to_local', {
    items: [{ path: '/sitecore/content/Tenant/Site/Home' }],
    includeMedia: true,
  });
  assert.ok(!r.isError, r.text);
  assert.match(r.text, /synced from prod to local/);
  assert.ok(sim.at('/sitecore/content/Tenant/Site/Home/Data/Text 1'));
  const report = await callText('devsync_last_report');
  assert.match(report.text, /^completed · prod → local/);
  const cloud = await callText('devsync_sync_to_local', {
    items: [{ path: '/sitecore/content/Tenant/Site/Home' }],
    target: 'prod',
  });
  assert.equal(cloud.isError, true);
  assert.match(cloud.text, /only write to a local CM/);
});

test('check setup reports through the tool', async () => {
  const { callText } = await connect({
    runHealthCheck: async () => ({
      healthy: false,
      summary: { ok: 1, warn: 0, fail: 1, skip: 0 },
      checks: [
        {
          id: 'docker',
          label: 'Docker',
          status: 'fail',
          detail: 'Docker is not running.',
          fix: 'Start Docker Desktop.',
        },
        { id: 'cli', label: 'Sitecore CLI', status: 'ok', detail: 'Version 6.0.23' },
      ],
    }),
  });
  const r = await callText('devsync_check_setup');
  assert.match(r.text, /✖ Docker: Docker is not running\.\n {4}Fix: Start Docker Desktop\./);
  assert.equal(r.structuredContent.healthy, false);
});

test('a stopped local CM is reported before anything is pulled', async () => {
  const { callText, sim } = await connect({
    preflightLocal: async () => [
      {
        id: 'cm-down',
        message: 'Your local CM (https://xmcloudcm.localhost) is not answering. Docker is not running.',
        fix: 'Start Docker Desktop.',
      },
    ],
  });
  const r = await callText('devsync_sync_to_local', { items: [{ path: '/sitecore/content/Tenant/Site/Home' }] });
  assert.equal(r.isError, true);
  assert.match(r.text, /Docker is not running\. Start Docker Desktop\./);
  assert.ok(!sim.at('/sitecore/content/Tenant/Site/Home'), 'nothing synced');
});
