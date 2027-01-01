'use strict';

/*
 * A Sitecore CLI login (and especially logout + login, to switch organization) rewrites
 * .sitecore/user.json. Depending on the CLI version, it can drop endpoints the developer set up:
 * connected cloud environments ("dev", "qa") and even the local CM. The login only needs to
 * renew the tokens of the login endpoint (xmCloud).
 *
 * DevSync keeps a copy of the endpoints it last saw (in its own app-data folder, never in the
 * repo). When user.json changes and the login endpoint got a NEW refresh token (a login
 * happened) while endpoints disappeared, DevSync puts those endpoints back. They get no tokens
 * of their own, so they use the fresh login through their "ref", exactly as "environment connect"
 * sets them up. A plain manual edit (no new login) is left alone.
 */
const fs = require('fs');
const path = require('path');
const { projectDataDir } = require('./paths');
const { isLoginEndpoint } = require('./project');

const TOKEN_FIELDS = /^(accessToken|refreshToken|expiresIn|expiresAt|lastUpdated|tokenType|idToken)$/i;
const snapFile = (root) => path.join(projectDataDir(root), 'endpoints.json');

function readUserJson(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, '.sitecore', 'user.json'), 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}
const loginKeys = (endpoints) => Object.keys(endpoints || {}).filter((k) => isLoginEndpoint(k, endpoints[k]));
const refreshTokens = (endpoints) =>
  loginKeys(endpoints)
    .map((k) => endpoints[k].refreshToken || endpoints[k].accessToken || '')
    .join('|');

function snapshot(root, uj = readUserJson(root)) {
  if (!uj || !uj.endpoints) return;
  fs.mkdirSync(projectDataDir(root), { recursive: true });
  const endpoints = {};
  for (const [k, ep] of Object.entries(uj.endpoints)) {
    endpoints[k] = Object.fromEntries(Object.entries(ep).filter(([f]) => !TOKEN_FIELDS.test(f)));
  }
  fs.writeFileSync(
    snapFile(root),
    JSON.stringify(
      { endpoints, login: refreshTokens(uj.endpoints).length ? hash(refreshTokens(uj.endpoints)) : '' },
      null,
      2,
    ),
  );
}

function hash(s) {
  return require('crypto').createHash('sha256').update(s).digest('hex').slice(0, 16);
}

/**
 * Compare user.json with the last copy. Returns { restored: [names] } after putting back the
 * endpoints a login removed, or { restored: [] }. Always refreshes the copy afterwards.
 */
function guardUserJson(root) {
  const uj = readUserJson(root);
  if (!uj || !uj.endpoints) return { restored: [] };
  let prev = null;
  try {
    prev = JSON.parse(fs.readFileSync(snapFile(root), 'utf8'));
  } catch {
    prev = null;
  }
  const restored = [];
  const loggedIn = prev && prev.login !== (refreshTokens(uj.endpoints) ? hash(refreshTokens(uj.endpoints)) : '');
  if (prev && loggedIn) {
    const have = new Set(Object.keys(uj.endpoints).map((k) => k.toLowerCase()));
    for (const [k, ep] of Object.entries(prev.endpoints || {})) {
      if (have.has(k.toLowerCase()) || isLoginEndpoint(k, ep)) continue;
      uj.endpoints[k] = ep;
      restored.push(k);
    }
    if (restored.length) {
      const file = path.join(root, '.sitecore', 'user.json');
      fs.copyFileSync(file, path.join(projectDataDir(root), 'user.json.before-restore'));
      fs.writeFileSync(file, JSON.stringify(uj, null, 2));
    }
  }
  snapshot(root, uj);
  return { restored };
}

module.exports = { guardUserJson, snapshot };
