'use strict';

/*
 * A quick, bounded look through the project's own code and config for things that change how the
 * cloud and the local CM behave. Used by Check setup next to the base-image check.
 *
 *  - the PipelineArgs.DisableUnsafeSerialization patch setting (SitecoreAI's stricter JSON
 *    serialization of PipelineArgs, base image of 29 Nov 2026): on, off, or not set;
 *  - places in C# code that use PipelineArgs.CustomData (the code that change can break).
 *
 * Skips generated and dependency folders, and stops after maxFiles files or timeBudgetMs.
 */
const fs = require('fs');
const path = require('path');

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'bin',
  'obj',
  '.next',
  'dist',
  'out',
  'build',
  'packages',
  'serialization',
  'items',
  '.vs',
  '.idea',
  'docker',
  'data',
  'deploy',
  'coverage',
  '.devsync',
]);
const SETTING_RE = /<setting\b[^>]*\bname\s*=\s*"PipelineArgs\.DisableUnsafeSerialization"[^>]*>/i;
const VALUE_RE = /\bvalue\s*=\s*"(true|false)"/i;
const CUSTOM_DATA_RE = /\bCustomData\s*(\[|\.(Add|TryAdd|TryGetValue|ContainsKey|Remove)\s*\()/;

function scanProject(root, { maxFiles = 20000, timeBudgetMs = 3000, now = Date.now } = {}) {
  const out = { setting: null, settingFile: null, customData: [], truncated: false };
  const started = now();
  let files = 0;
  const stack = [root];
  while (stack.length) {
    if (files >= maxFiles || now() - started > timeBudgetMs) {
      out.truncated = true;
      break;
    }
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith('.')) stack.push(full);
        continue;
      }
      if (!e.isFile()) continue;
      const ext = path.extname(e.name).toLowerCase();
      if (ext !== '.config' && ext !== '.cs') continue;
      files++;
      let text;
      try {
        const st = fs.statSync(full);
        if (st.size > 2 * 1024 * 1024) continue;
        text = fs.readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      if (ext === '.config') {
        const m = SETTING_RE.exec(text);
        if (m) {
          const v = VALUE_RE.exec(m[0]);
          if (v) {
            out.setting = v[1].toLowerCase() === 'true';
            out.settingFile = path.relative(root, full);
          }
        }
      } else if (CUSTOM_DATA_RE.test(text)) {
        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++)
          if (CUSTOM_DATA_RE.test(lines[i])) out.customData.push({ file: path.relative(root, full), line: i + 1 });
      }
    }
  }
  return out;
}

module.exports = { scanProject };
