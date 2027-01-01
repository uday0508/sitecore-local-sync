'use strict';

/*
 * "Connected · 0 site(s)": the Sitecore CLI login belongs to ONE organization (picked in the
 * browser when you are a member of several). Its token still works against an environment of
 * another organization, but that environment shows no content to it. These helpers tell that
 * case apart from a plain permissions problem.
 *
 *   tokenOrg(jwt)        organization name/id from the login token's claims, when present
 *   hostOrgKey(host)     the organization part of a SitecoreAI host:
 *                        xmc-<org><4 hex>-<project><4 hex>-<environment><4 hex>.sitecorecloud.io
 *   orgMismatch(...)     true / false / null (can't tell)
 */

function decodeClaims(jwt) {
  try {
    const part = String(jwt || '').split('.')[1];
    return part ? JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) : {};
  } catch {
    return {};
  }
}

/** { id, name } of the organization the token was issued for (claims vary; both may be null). */
function tokenOrg(jwt) {
  const c = decodeClaims(jwt);
  const byEnd = (re) => {
    const k = Object.keys(c).find((key) => re.test(key));
    return k ? String(c[k]) : null;
  };
  return {
    id: byEnd(/(^|[/_])org(anization)?_?id$/i),
    name: byEnd(/(^|[/_])org(anization)?_?display_?name$/i) || byEnd(/(^|[/_])org(anization)?_?name$/i),
  };
}

/** "contosomotor" from "xmc-contosomotor2e12-contosoweb1217-dev6f49.sitecorecloud.io". */
function hostOrgKey(host) {
  const h = String(host || '')
    .replace(/^https?:\/\//i, '')
    .split(/[/:]/)[0]
    .toLowerCase();
  const m = /^xmc-([a-z0-9]+)-[a-z0-9]+-[a-z0-9]+\.sitecorecloud\.io$/.exec(h);
  if (!m || m[1].length < 6) return null;
  return m[1].slice(0, -4); // drop the 4-character suffix Sitecore appends
}

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');

/**
 * Does `host` belong to a different organization than the login?
 * Compares with hosts known to be in the login's organization (from the project list) first,
 * then with the organization name in the token. null when there is nothing to compare.
 */
function orgMismatch(host, { orgHosts = [], org = null } = {}) {
  const key = hostOrgKey(host);
  if (!key) return null;
  const keys = [...new Set(orgHosts.map(hostOrgKey).filter(Boolean))];
  if (keys.length) return !keys.includes(key);
  const name = norm(org && org.name);
  if (name.length >= 4) return !(name.startsWith(key) || key.startsWith(name.slice(0, key.length)));
  return null;
}

module.exports = { tokenOrg, hostOrgKey, orgMismatch, decodeClaims };
