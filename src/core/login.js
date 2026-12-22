'use strict';

/*
 * Sitecore CLI login, run by DevSync itself (no terminal to find or type into):
 *  - always in the project folder, so the fresh tokens land in THIS project's .sitecore/user.json
 *    (a reused terminal sitting in another project's folder logged that project in instead);
 *  - the device code and sign-in URL the CLI prints are passed to the UI as they appear;
 *  - DevSync knows when the login finished, so it reconnects straight away (no file watching).
 * switchOrg logs out first, so the browser asks for the organization again.
 */
const { runCliOnce } = require('./workspace');
const { cloudArgs, formFor } = require('./cliForm');
const { isCancelled } = require('./util');

const CODE_RE = /user\s*code\s*[:=]\s*([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})*)/i;
const URL_RE = /(https:\/\/[^\s"'<>]+)/i;
const LOGIN_WAIT_MS = 20 * 60 * 1000; // device codes expire long before this; the CLI exits by itself

/** Pick the device code and sign-in URL out of a CLI output line. */
function parseLoginLine(line, seen = {}) {
  const out = { ...seen };
  const code = CODE_RE.exec(line);
  if (code) out.code = code[1].toUpperCase();
  const url = URL_RE.exec(line);
  if (url && /sitecore/i.test(url[1]) && (!out.url || /activate|device|user_code/i.test(url[1]))) out.url = url[1].replace(/[).,]+$/, '');
  return out;
}

async function runLogin(root, { switchOrg = false, dotnet, onLine = () => {}, onPrompt = () => {}, signal, run = runCliOnce } = {}) {
  const form = formFor(root);
  const opts = { cwd: root, dotnet, signal, idleMs: LOGIN_WAIT_MS, maxIdleMs: LOGIN_WAIT_MS };
  if (switchOrg) {
    try { await run(cloudArgs(form, ['logout']), { ...opts, onLine }); } catch (e) { if (isCancelled(e)) throw e; /* not logged in: fine */ }
  }
  let seen = {};
  let last = '';
  try {
    await run(cloudArgs(form, ['login']), {
      ...opts,
      onLine: (line, kind) => {
        onLine(line, kind);
        if (kind !== 'cmd' && line.trim()) last = line.trim();
        const next = parseLoginLine(line, seen);
        if (next.code !== seen.code || next.url !== seen.url) { seen = next; onPrompt({ ...seen }); }
      },
    });
  } catch (e) {
    if (isCancelled(e)) throw e;
    const why = last && !/pending|waiting/i.test(last) ? last.replace(/^\[\w+\]\s*/, '') : '';
    const err = new Error(why ? `Login didn't finish: ${why}` : "Login didn't finish.");
    err.cause = e;
    throw err;
  }
}

module.exports = { runLogin, parseLoginLine };
