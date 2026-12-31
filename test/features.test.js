'use strict';

// Item search, base-image parity, progressive metadata pull.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-features-'));
const { loadProject } = require('../src/core/project');
const { saveProfile } = require('../src/core/profiles');
const { planSync, executeSync } = require('../src/core/sync');
const { AuthoringClient } = require('../src/core/graphql');
const { runHealthCheck } = require('../src/core/doctor');
const { scanProject } = require('../src/core/codeScan');
const { getPref } = require('../src/core/workspace');
const { fakeClient, sampleTree, tempProject, scsSim, withFolders, G } = require('./helpers');

// ---- Search ---------------------------------------------------------------------------------
test('searchItems: name contains, under the site, one row per item; falls back to lower case', async () => {
  const queries = [];
  const hit = (id, name, p) => ({ innerItem: { itemId: id, name, path: p, hasChildren: false, template: { name: 'Page', templateId: G(50) } } });
  const fetchImpl = async (_url, init) => {
    const q = JSON.parse(init.body).query; queries.push(q);
    const results = /"Products"/.test(q) ? [] : [hit(G(5), 'Products', '/sitecore/content/Acme/Home/Products'), hit(G(5), 'Products', '/sitecore/content/Acme/Home/Products'), hit(G(6), 'Products Data', '/sitecore/content/Acme/Home/Products/Products Data')];
    const body = JSON.stringify({ data: { search: { totalCount: results.length, results } } });
    return { ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => JSON.parse(body), text: async () => body };
  };
  const c = new AuthoringClient({ host: 'https://cm.example', tokenProvider: { getToken: async () => 't' }, fetchImpl });
  const r = await c.searchItems({ rootId: G(1), text: 'Products' });
  assert.deepEqual(r.items.map((i) => i.name), ['Products', 'Products Data']);
  assert.equal(queries.length, 2, 'as typed, then lower case');
  assert.match(queries[0], /criteriaType: CONTAINS, field: "_name", value: "Products"/);
  assert.match(queries[0], /operator: MUST, field: "_path"/);
  assert.match(queries[1], /value: "products"/);
});

// ---- Base-image parity ----------------------------------------------------------------------
const NOW = Date.parse('2026-12-31T10:00:00Z');
const projectWith = (dir) => ({ root: dir, sitecoreJson: { modules: [] }, userJson: { endpoints: { local: { host: 'https://xmcloudcm.localhost', allowWrite: true } } }, endpoints: [{ name: 'local', kind: 'local', host: 'https://xmcloudcm.localhost' }], hasToolManifest: true, hasUserJson: true });
const execWithImage = (created) => async (cmd, args) => {
  if (args[0] === 'ps') return { code: 0, stdout: 'acme-cm-1\tacme-cm:latest\tUp 2 hours\n', stderr: '' };
  if (args[0] === 'images') return { code: 0, stdout: `scr.sitecore.com/xmcloud/xmcloud-cm:1-ltsc2022\t${created} +0000 UTC\n`, stderr: '' };
  return { code: 1, stdout: '', stderr: '' };
};
const check = async (dir, created) => {
  const r = await runHealthCheck({ project: projectWith(dir), target: 'local', exec: execWithImage(created), cli: async () => ({ output: '6.0.23' }), fetchLocal: async () => ({ status: 200 }), fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }), now: NOW });
  return r.checks.find((c) => c.id === 'base-image');
};

test('base image older than the cloud\'s 29 Nov change: named, with the code it affects', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  fs.mkdirSync(path.join(dir, 'src', 'Feature'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'Feature', 'Processor.cs'), 'class P {\n  void Process(PipelineArgs args) {\n    args.CustomData["cart"] = new Cart();\n  }\n}\n');
  const c = await check(dir, '2026-11-20 10:00:00');
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /41 days old · older than the cloud's 29 Nov 2026 base image/);
  assert.match(c.detail, /CustomData \(1×, e\.g\. src\/Feature\/Processor\.cs:3\)/);
  assert.match(c.fix, /docker compose pull/); assert.match(c.fix, /DisableUnsafeSerialization/);
});

test('a patch that turns the stricter serialization on counts as matching the cloud', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  fs.mkdirSync(path.join(dir, 'src', 'platform', 'App_Config', 'Include'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'platform', 'App_Config', 'Include', 'z.config'), '<configuration><sitecore><settings><setting name="PipelineArgs.DisableUnsafeSerialization" value="true" /></settings></sitecore></configuration>');
  const c = await check(dir, '2026-11-20 10:00:00');
  assert.equal(c.status, 'warn'); assert.match(c.detail, /41 days old \(1-ltsc2022\); the cloud runs the newest one/, 'only the age remains');
  const fresh = await check(dir, '2026-12-28 10:00:00');
  assert.equal(fresh.status, 'ok');
});

test('the setting turned off is flagged as a temporary fallback; new image and clean code is ok', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  fs.writeFileSync(path.join(dir, 'Patch.config'), '<setting value="false" name="PipelineArgs.DisableUnsafeSerialization"/>');
  const c = await check(dir, '2026-12-28 10:00:00');
  assert.equal(c.status, 'warn'); assert.match(c.detail, /DisableUnsafeSerialization is false \(Patch\.config\)/);
  const clean = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  assert.equal((await check(clean, '2026-12-28 10:00:00')).status, 'ok');
});

test('codeScan skips dependency folders and stops on its budget', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-'));
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'a.cs'), 'args.CustomData["a"] = 1;');
  assert.deepEqual(scanProject(dir).customData, []);
  let t = 0;
  assert.equal(scanProject(dir, { now: () => (t += 5000) }).truncated, true);
});

// ---- Progressive metadata pull --------------------------------------------------------------
const SYSTEM = [{ id: G(199), path: '/sitecore/templates/System/Templates/Standard template' }, { id: G(198), path: '/sitecore/templates/System/Templates/Folder' }, { id: G(196), path: '/sitecore/templates/System/Templates/Template' }];
const cloud = () => withFolders([...sampleTree(), { id: G(198), path: '/sitecore/templates/System/Templates/Folder' }]).filter((v, i, a) => a.findIndex((x) => x.id === v.id) === i);
const local = () => [...SYSTEM, { id: G(104), path: '/sitecore/templates/Foundation/Tenant' }, { id: G(1), path: '/sitecore/content/Tenant', template: G(104) }, { id: G(2), path: '/sitecore/content/Tenant/Site', template: G(104) }];
const tools = (dir, version) => { fs.mkdirSync(path.join(dir, '.config'), { recursive: true }); fs.writeFileSync(path.join(dir, '.config', 'dotnet-tools.json'), JSON.stringify({ version: 1, isRoot: true, tools: { 'sitecore.cli': { version, commands: ['sitecore'] } } })); };

async function bigSync(version) {
  const dir = tempProject();
  if (version) tools(dir, version);
  const items = cloud();
  const sim = scsSim({ cloud: items, local: local(), timeoutUnlessProgressive: true });
  const profile = saveProfile(dir, { name: 'big', source: 'prod', target: 'local', selections: [{ id: G(3), path: '/sitecore/content/Tenant/Site/Home', scope: 'ItemAndDescendants' }], dependencies: {} });
  const client = fakeClient(items);
  const planned = await planSync(client, profile, { projectRoot: dir, localClient: sim.api });
  return { dir, run: () => executeSync(loadProject(dir), profile, planned, { client, dotnet: sim.dotnet, localClient: sim.api }) };
}

test('a timed-out pull is retried in smaller batches, and DevSync remembers it for the project', async () => {
  const { dir, run } = await bigSync('6.0.23');
  const r = await run();
  assert.ok(r.pulled > 0);
  const note = r.report.issues.find((i) => i.type === 'progressive');
  assert.ok(note, 'the report says what happened'); assert.equal(note.severity, 'info');
  assert.equal(getPref(dir, 'progressiveMetadataPull'), true);
  // Next sync: on from the start, no timeout, no notice.
  const again = await run();
  assert.ok(!again.report.issues.some((i) => i.type === 'progressive'));
});

test('a CLI older than 6.0.23 gets a clear "update the CLI" error instead', async () => {
  const { run } = await bigSync('5.2.113');
  await assert.rejects(run(), (e) => /Update the Sitecore CLI to 6\.0\.23/.test(e.message) && /dotnet tool update sitecore\.cli/.test(e.hint));
});
