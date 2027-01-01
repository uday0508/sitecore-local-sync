'use strict';

// Check setup: local base image vs known cloud behaviour changes, and the project code scan.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DEVSYNC_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dshome-baseimage-'));
const { runHealthCheck } = require('../src/core/doctor');
const { scanProject } = require('../src/core/codeScan');

const NOW = Date.parse('2026-12-31T10:00:00Z');
const projectWith = (dir) => ({
  root: dir,
  sitecoreJson: { modules: [] },
  userJson: { endpoints: { local: { host: 'https://xmcloudcm.localhost', allowWrite: true } } },
  endpoints: [{ name: 'local', kind: 'local', host: 'https://xmcloudcm.localhost' }],
  hasToolManifest: true,
  hasUserJson: true,
});
const execWithImage = (created) => async (cmd, args) => {
  if (args[0] === 'ps') return { code: 0, stdout: 'acme-cm-1\tacme-cm:latest\tUp 2 hours\n', stderr: '' };
  if (args[0] === 'images')
    return { code: 0, stdout: `scr.sitecore.com/xmcloud/xmcloud-cm:1-ltsc2022\t${created} +0000 UTC\n`, stderr: '' };
  return { code: 1, stdout: '', stderr: '' };
};
const check = async (dir, created) => {
  const r = await runHealthCheck({
    project: projectWith(dir),
    target: 'local',
    exec: execWithImage(created),
    cli: async () => ({ output: '6.0.23' }),
    fetchLocal: async () => ({ status: 200 }),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    now: NOW,
  });
  return r.checks.find((c) => c.id === 'base-image');
};

test("base image older than the cloud's 29 Nov change: named, with the code it affects", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  fs.mkdirSync(path.join(dir, 'src', 'Feature'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'Feature', 'Processor.cs'),
    'class P {\n  void Process(PipelineArgs args) {\n    args.CustomData["cart"] = new Cart();\n  }\n}\n',
  );
  const c = await check(dir, '2026-11-20 10:00:00');
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /41 days old · older than the cloud's 29 Nov 2026 base image/);
  assert.match(c.detail, /CustomData \(1×, e\.g\. src\/Feature\/Processor\.cs:3\)/);
  assert.match(c.fix, /docker compose pull/);
  assert.match(c.fix, /DisableUnsafeSerialization/);
});

test('a patch that turns the stricter serialization on counts as matching the cloud', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  fs.mkdirSync(path.join(dir, 'src', 'platform', 'App_Config', 'Include'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'platform', 'App_Config', 'Include', 'z.config'),
    '<configuration><sitecore><settings><setting name="PipelineArgs.DisableUnsafeSerialization" value="true" /></settings></sitecore></configuration>',
  );
  const c = await check(dir, '2026-11-20 10:00:00');
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /41 days old \(1-ltsc2022\); the cloud runs the newest one/, 'only the age remains');
  const fresh = await check(dir, '2026-12-28 10:00:00');
  assert.equal(fresh.status, 'ok');
});

test('the setting turned off is flagged as a temporary fallback; new image and clean code is ok', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-'));
  fs.writeFileSync(
    path.join(dir, 'Patch.config'),
    '<setting value="false" name="PipelineArgs.DisableUnsafeSerialization"/>',
  );
  const c = await check(dir, '2026-12-28 10:00:00');
  assert.equal(c.status, 'warn');
  assert.match(c.detail, /DisableUnsafeSerialization is false \(Patch\.config\)/);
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
