'use strict';

/*
 * Why isn't the local CM healthy? Reads the container's Docker health check and the end of its
 * log, and turns the usual causes into one sentence plus a fix:
 *   license missing/expired, databases unreachable, Solr unreachable, a missing assembly in your
 *   build, an invalid config patch, or "still starting".
 * Used by Check setup when the proxy answers 404.
 */

const PATTERNS = [
  {
    re: /licen[cs]e[^\n]*(expired|has expired|is not valid|invalid|not found|missing)|Sitecore\.Licensing|LicenseException/i,
    reason: 'The Sitecore license is missing or expired.',
    fix: 'Put a valid license.xml where your init.ps1 expects it, run init.ps1, then restart the containers.',
    fixId: null,
  },
  {
    re: /Could not load file or assembly ['"]?([^'",\s]+)/i,
    reason: (m) => `Your build is missing ${m[1]}.`,
    fix: 'Rebuild your solution, then run ./up.ps1.',
    fixId: null,
  },
  {
    re: /(Cannot open database|Login failed for user|network-related or instance-specific error|A connection was successfully established with the server, but then an error occurred|SqlException)/i,
    reason: "The CM can't reach its databases.",
    fix: 'Run ./up.ps1 again. If it stays, check that mssql and mssql-init started.',
    fixId: null,
  },
  {
    re: /(Solr[^\n]*(refused|unreachable|not available|404|could not connect)|SolrConnection|Unable to connect to the remote server[^\n]*8983)/i,
    reason: "The CM can't reach Solr.",
    fix: 'Run ./up.ps1 again. If it stays, check that solr and solr-init started.',
    fixId: null,
  },
  {
    re: /(ConfigurationErrorsException|Configuration Error|Could not find configuration node|patch:[^\n]*error|XmlException)/i,
    reason: 'A config patch is invalid.',
    fix: 'Fix the config file named in the CM log, then restart the CM.',
    fixId: 'cm-logs',
  },
];

/** Parse `docker inspect --format "{{json .State.Health}}"` output. */
function parseHealth(stdout) {
  try {
    const h = JSON.parse(String(stdout || '').trim());
    if (!h || !h.Status) return null;
    const last = (h.Log || []).slice(-1)[0];
    return { status: h.Status, streak: h.FailingStreak || 0, output: last ? String(last.Output || '').trim() : '' };
  } catch {
    return null;
  }
}

const firstUseful = (text) =>
  String(text || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !/^\s*at\s/.test(l) && l.length > 3) || '';

/**
 * diagnoseCm(exec, container) -> { state: 'healthy'|'starting'|'unhealthy'|'unknown', reason, fix, fixId, evidence }
 * exec(cmd, args) -> { code, stdout, stderr }
 */
async function diagnoseCm(exec, container) {
  if (!container) return { state: 'unknown', reason: '', fix: '', fixId: null, evidence: '' };
  const ins = await exec('docker', ['inspect', '--format', '{{json .State.Health}}', container]).catch(() => ({
    code: 1,
    stdout: '',
  }));
  const health = ins.code === 0 ? parseHealth(ins.stdout) : null;
  const logs = await exec('docker', ['logs', '--tail', '400', container]).catch(() => ({
    code: 1,
    stdout: '',
    stderr: '',
  }));
  const text = `${(health && health.output) || ''}\n${logs.stdout || ''}\n${logs.stderr || ''}`;
  for (const p of PATTERNS) {
    const m = p.re.exec(text);
    if (m) {
      const line = text.split(/\r?\n/).find((l) => p.re.test(l)) || '';
      return {
        state: health ? health.status : 'unhealthy',
        reason: typeof p.reason === 'function' ? p.reason(m) : p.reason,
        fix: p.fix,
        fixId: p.fixId,
        evidence: line.trim().slice(0, 240),
      };
    }
  }
  if (health && health.status === 'starting')
    return {
      state: 'starting',
      reason: "The CM is still starting (its health check hasn't passed yet).",
      fix: 'Wait a few minutes. The first start after new images is slow.',
      fixId: null,
      evidence: '',
    };
  if (health && health.status === 'unhealthy') {
    const why = firstUseful(health.output);
    return {
      state: 'unhealthy',
      reason: `The CM's health check fails${why ? `: ${why.slice(0, 160)}` : '.'}`,
      fix: 'Run ./up.ps1 again. If it stays, open the CM log.',
      fixId: 'cm-logs',
      evidence: why,
    };
  }
  if (health && health.status === 'healthy')
    return { state: 'healthy', reason: '', fix: '', fixId: null, evidence: '' };
  return { state: 'unknown', reason: '', fix: '', fixId: null, evidence: '' };
}

module.exports = { diagnoseCm, parseHealth };
