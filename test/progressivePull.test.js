'use strict';

// Progressive metadata pull: retry in smaller batches when the CM times out.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-progressive-'));
const { loadProject } = require('../src/core/project');
const { saveProfile } = require('../src/core/profiles');
const { planSync, executeSync } = require('../src/core/sync');
const { getPref } = require('../src/core/workspace');
const { fakeClient, sampleTree, tempProject, scsSim, withFolders, G } = require('./helpers');

const SYSTEM = [
  { id: G(199), path: '/sitecore/templates/System/Templates/Standard template' },
  { id: G(198), path: '/sitecore/templates/System/Templates/Folder' },
  { id: G(196), path: '/sitecore/templates/System/Templates/Template' },
];
const cloud = () =>
  withFolders([...sampleTree(), { id: G(198), path: '/sitecore/templates/System/Templates/Folder' }]).filter(
    (v, i, a) => a.findIndex((x) => x.id === v.id) === i,
  );
const local = () => [
  ...SYSTEM,
  { id: G(104), path: '/sitecore/templates/Foundation/Tenant' },
  { id: G(1), path: '/sitecore/content/Tenant', template: G(104) },
  { id: G(2), path: '/sitecore/content/Tenant/Site', template: G(104) },
];
const tools = (dir, version) => {
  fs.mkdirSync(path.join(dir, '.config'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.config', 'dotnet-tools.json'),
    JSON.stringify({ version: 1, isRoot: true, tools: { 'sitecore.cli': { version, commands: ['sitecore'] } } }),
  );
};

async function bigSync(version) {
  const dir = tempProject();
  if (version) tools(dir, version);
  const items = cloud();
  const sim = scsSim({ cloud: items, local: local(), timeoutUnlessProgressive: true });
  const profile = saveProfile(dir, {
    name: 'big',
    source: 'prod',
    target: 'local',
    selections: [{ id: G(3), path: '/sitecore/content/Tenant/Site/Home', scope: 'ItemAndDescendants' }],
    dependencies: {},
  });
  const client = fakeClient(items);
  const planned = await planSync(client, profile, { projectRoot: dir, localClient: sim.api });
  return {
    dir,
    run: () => executeSync(loadProject(dir), profile, planned, { client, dotnet: sim.dotnet, localClient: sim.api }),
  };
}

test('a timed-out pull is retried in smaller batches, and DevSync remembers it for the project', async () => {
  const { dir, run } = await bigSync('6.0.23');
  const r = await run();
  assert.ok(r.pulled > 0);
  const note = r.report.issues.find((i) => i.type === 'progressive');
  assert.ok(note, 'the report says what happened');
  assert.equal(note.severity, 'info');
  assert.equal(getPref(dir, 'progressiveMetadataPull'), true);
  // Next sync: on from the start, no timeout, no notice.
  const again = await run();
  assert.ok(!again.report.issues.some((i) => i.type === 'progressive'));
});

test('a CLI older than 6.0.23 gets a clear "update the CLI" error instead', async () => {
  const { run } = await bigSync('5.2.113');
  await assert.rejects(
    run(),
    (e) => /Update the Sitecore CLI to 6\.0\.23/.test(e.message) && /dotnet tool update sitecore\.cli/.test(e.hint),
  );
});
