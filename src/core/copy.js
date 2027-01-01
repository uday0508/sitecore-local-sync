'use strict';

/*
 * "Copy to environment": the cloud-to-cloud counterpart of executeSync. The plan comes from the
 * same planSync (with the TARGET environment's read-only Authoring client standing in for the
 * local CM, so items the target already has with the same ID are left out), then the copy runs
 * through the Content Transfer API and Item Transfer API (see transfer.js).
 */
const { resolveEndpoint, isLocalHost, isLoginEndpoint, getEndpoint } = require('./project');
const { automationClientProvider, cliSessionProvider } = require('./auth');
const { TransferApi, planToTrees, copyBetweenEnvironments } = require('./transfer');
const { saveReport } = require('./report');
const { setLastSync } = require('./profiles');

/** Is this endpoint a cloud environment DevSync may copy into? */
function isCloudTarget(project, name) {
  const ep = name && resolveEndpoint(project.userJson, name);
  return !!(ep && ep.host && !isLocalHost(ep.host) && !isLoginEndpoint(ep.name, getEndpoint(project.userJson, name)));
}

/** Names that look like production get an extra confirmation in the UI. */
function looksLikeProduction(name, host = '') {
  return /(^|[^a-z])(prod|production|prd|live)([^a-z]|$)/i.test(`${name} ${host}`);
}

function tokenProviderFor(project, name, auth, fetchImpl) {
  if (auth && auth.mode === 'automation' && auth.clientId && auth.clientSecret) {
    return automationClientProvider({ clientId: auth.clientId, clientSecret: auth.clientSecret, fetchImpl });
  }
  return cliSessionProvider({ endpoint: resolveEndpoint(project.userJson, name), fetchImpl });
}

/**
 * Options:
 *   client       read-only Authoring client for the source (its token is reused for the export)
 *   sourceAuth   { mode, clientId, clientSecret } used for the source's Content Transfer API calls
 *   targetAuth   same, for the target (default: the CLI login)
 *   fetchImpl, signal, onEvent, transferOptions (passed to copyBetweenEnvironments; tests use it)
 */
async function executeCopy(
  project,
  profile,
  planned,
  { client, sourceAuth, targetAuth, fetchImpl = fetch, signal = null, onEvent = () => {}, transferOptions = {} } = {},
) {
  const t0 = Date.now();
  const startedAt = new Date().toISOString();
  const emit = (e) => onEvent(e);
  const issues = [];
  if (!isCloudTarget(project, profile.target)) throw new Error(`"${profile.target}" is not a cloud environment.`);
  const srcEp = resolveEndpoint(project.userJson, profile.source);
  const tgtEp = resolveEndpoint(project.userJson, profile.target);
  if (String(srcEp.host).toLowerCase() === String(tgtEp.host).toLowerCase())
    throw new Error('The source and target are the same environment. Pick a different target.');

  const source = new TransferApi({
    host: srcEp.host,
    label: 'source',
    fetchImpl,
    tokenProvider:
      sourceAuth && sourceAuth.mode === 'automation'
        ? tokenProviderFor(project, profile.source, sourceAuth, fetchImpl)
        : (client && client.tokenProvider) || tokenProviderFor(project, profile.source, null, fetchImpl),
  });
  const target = new TransferApi({
    host: tgtEp.host,
    label: 'target',
    fetchImpl,
    tokenProvider: tokenProviderFor(project, profile.target, targetAuth, fetchImpl),
  });

  const finish = (status, error, r = {}) => {
    const report = {
      at: startedAt,
      durationMs: Date.now() - t0,
      status,
      error,
      kind: 'copy',
      project: project.root,
      profile: profile.name || 'Quick copy',
      source: profile.source,
      target: profile.target,
      mode: planned.mode,
      dryRun: false,
      counts: {
        includes: planned.plan.includes.length,
        exported: r.exported || 0,
        imported: r.transferred || 0,
        alreadyInTarget: planned.alreadyLocal || 0,
        skippedItems: Math.max(0, (r.items || 0) - (r.transferred || 0)),
      },
      issues,
    };
    report.file = saveReport(project.root, report);
    emit({ type: 'report', report });
    return report;
  };

  try {
    const trees = await planToTrees(planned, { client });
    const r = await copyBetweenEnvironments({ source, target, trees, signal, onEvent: emit, ...transferOptions });
    for (const v of r.validationErrors)
      issues.push({
        type: 'copy-validation',
        severity: 'warning',
        path: (/\/sitecore\/[^\s,;)]+/.exec(v) || [''])[0],
        detail: v,
        fix: 'Check this item in the target environment. Run the copy again after fixing the cause in the source.',
      });
    if (r.items > r.transferred)
      issues.push({
        type: 'copy-partial',
        severity: 'warning',
        path: '',
        detail: `${r.items - r.transferred} of ${r.items} items not written to the target.`,
        fix: 'Check them in the target, then copy again.',
      });
    if (planned.alreadyLocal)
      issues.push({
        type: 'notice',
        severity: 'info',
        path: '',
        detail: `${planned.alreadyLocal} definitions and folders already in the target; left out.`,
        fix: '',
      });
    setLastSync(project.root, profile.name || 'adhoc', startedAt, {
      includes: planned.plan.includes.length,
      items: r.transferred,
      mode: planned.mode,
    });
    const report = finish('completed', null, r);
    return { copied: r.transferred, exported: r.exported, report };
  } catch (e) {
    if (e.cancelled) {
      issues.push({
        type: 'notice',
        severity: 'warning',
        path: '',
        detail: 'Copy cancelled. Items already imported stay in the target.',
        fix: 'Copy again to finish.',
      });
      try {
        e.report = finish('cancelled', e.message);
      } catch {
        /* best effort */
      }
      throw e;
    }
    issues.push({
      type: 'error',
      severity: 'error',
      path: '',
      detail: e.message,
      fix:
        e.code === 'TRANSFER_AUTH'
          ? 'Ask an Organization Admin or Owner for automation credentials for that environment.'
          : 'See the Log tab for details.',
    });
    try {
      e.report = finish('failed', e.message);
    } catch {
      /* best effort */
    }
    emit({ type: 'error', message: e.message });
    throw e;
  }
}

module.exports = { executeCopy, isCloudTarget, looksLikeProduction };
