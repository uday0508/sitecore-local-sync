'use strict';
const nOf = (n, w, pl) => `${n} ${n === 1 ? w : pl || w + 's'}`;

const { loginCommand } = require('./cliForm');
const { probeHost } = require('./preflight');

const fs = require('fs');
const path = require('path');
const { AuthoringClient } = require('./graphql');
const { automationClientProvider, cliSessionProvider } = require('./auth');
const { resolveEndpoint, isLoginEndpoint, getEndpoint, isLocalHost, readJson } = require('./project');
const { isFresh } = require('./auth');
const { discoverDependencies, DEFAULT_DEP_OPTIONS } = require('./dependencies');
const { findChangedItems } = require('./delta');
const { buildPlan, toModuleJson } = require('./plan');
const { maskDirectory, DEFAULT_MASK_OPTIONS } = require('./mask');
const {
  prepareWorkspace,
  assertSafeTargets,
  runCli,
  syncTokensBack,
  pushTokensInto,
  countYaml,
  setPref,
  cliSupportsProgressive,
  setWorkspaceSerialization,
  workspaceSerialization,
} = require('./workspace');
const { explainCliFailure, keyErrorLines } = require('./cliErrors');
const { saveReport } = require('./report');
const {
  loadManifest,
  saveManifest,
  itemsFromPulled,
  detectAfterPull,
  detectByIndex,
  mergeAfterDelta,
} = require('./manifest');
const { normPath, throwIfAborted, isCancelled, CancelledError } = require('./util');
const {
  readTree,
  findConflicts,
  collisionsFromOutput,
  conflictFromCollision,
  backupConflicts,
  batchParents,
  cleanupModule,
  skipInWorkspace,
  ignorePathInModule,
  parentPath,
} = require('./conflicts');
const { getLastSync, setLastSync } = require('./profiles');
const {
  badClonesFromOutput,
  readWorkspaceItems,
  stripCloneLink,
  skipItems,
  invalidFilesFromOutput,
} = require('./clones');
const {
  pullExtra,
  ensureTemplates,
  ensureReferences,
  ensureLanguages,
  missingTemplatesFromOutput,
  writeDefinitionPaths,
  dropItemsUsingTemplates,
} = require('./closure');

/** Build a read-only Authoring API client for the source (cloud) endpoint. */
function createSourceClient(project, sourceName, auth = {}, { fetchImpl = fetch, log } = {}) {
  const ep = resolveEndpoint(project.userJson, sourceName);
  if (!ep || !ep.host) throw new Error(`Endpoint "${sourceName}" has no host in .sitecore/user.json.`);
  if (isLoginEndpoint(ep.name, getEndpoint(project.userJson, sourceName))) {
    throw new Error(
      `"${sourceName}" is your Sitecore Cloud login (${ep.host}), not an environment. Use "Add cloud environment" to connect one.`,
    );
  }
  const tokenProvider =
    auth.mode === 'automation'
      ? automationClientProvider({ clientId: auth.clientId, clientSecret: auth.clientSecret, fetchImpl })
      : cliSessionProvider({ endpoint: ep, fetchImpl });
  return new AuthoringClient({ host: ep.host, tokenProvider, fetchImpl, log });
}

/**
 * Read/write Authoring API client for the LOCAL CM (target endpoint), used to check paths and
 * to move conflicting local items to the Recycle Bin by ID. It reuses the Sitecore CLI login
 * from .sitecore/user.json (the local endpoint refs the cloud login). If it has to refresh
 * the token, the rotated tokens are written back so the CLI keeps working.
 * Pass fetchImpl = electron net.fetch in the desktop app, so the local dev certificate is trusted.
 */
function createLocalClient(project, targetName, { fetchImpl = fetch, log } = {}) {
  const ep = resolveEndpoint(project.userJson, targetName);
  if (!ep || !ep.host || !isLocalHost(ep.host)) return null;
  const tokenProvider = {
    async getToken(force = false) {
      const fresh = resolveEndpoint(readJson(project.userJsonPath), targetName) || {};
      if (!force && fresh.accessToken && isFresh(fresh.accessToken)) return fresh.accessToken;
      if (fresh.refreshToken && fresh.clientId) {
        const res = await fetch(
          `${String(fresh.authority || 'https://auth.sitecorecloud.io').replace(/\/+$/, '')}/oauth/token`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
              grant_type: 'refresh_token',
              client_id: fresh.clientId,
              refresh_token: fresh.refreshToken,
            }).toString(),
            signal: AbortSignal.timeout(30000),
          },
        );
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.access_token)
          throw new Error(`Your Sitecore login has expired. Run "${loginCommand()}" in the project folder.`);
        const uj = readJson(project.userJsonPath);
        const holder =
          fresh.tokenSource &&
          Object.keys(uj.endpoints || {}).find((k) => k.toLowerCase() === fresh.tokenSource.toLowerCase());
        if (holder) {
          uj.endpoints[holder].accessToken = json.access_token;
          if (json.refresh_token) uj.endpoints[holder].refreshToken = json.refresh_token;
          fs.writeFileSync(project.userJsonPath, JSON.stringify(uj, null, 2));
        }
        return json.access_token;
      }
      if (fresh.accessToken) return fresh.accessToken;
      throw new Error(`No Sitecore login found for the local CM. Run "${loginCommand()}".`);
    },
  };
  return new AuthoringClient({ host: ep.host, tokenProvider, fetchImpl, log, allowWrite: true });
}

/**
 * Work out what to pull. mode = "full" | "delta".
 * Returns everything the UI needs to show a preview before anything runs.
 */
// Folders that ship inside every SitecoreAI CM image. Used only when the local API can't be reached.
const SHIPPED = [
  /^\/sitecore\/templates\/system(\/|$)/i,
  /\/(experience accelerator|jss experience accelerator|headless experience accelerator|javascript services)(\/|$)/i,
  /^\/sitecore\/templates\/sample(\/|$)/i,
  /^\/sitecore\/layout\/(devices|simulators|layouts\/system)(\/|$)/i,
];
const isShipped = (p) => SHIPPED.some((re) => re.test(p));

/**
 * Drop definitions (templates, renderings) and parent folders that the local CM already has with
 * the SAME ID: Sitecore's own items ship in both images, and repo-serialized ones are already
 * pushed. Pulling them would only cost time. Content is never dropped here.
 */
async function pruneAlreadyLocal(client, localClient, plan, log) {
  const candidates = plan.includes.filter((i) => ['template', 'layout', 'ancestor'].includes(i.kind));
  if (!candidates.length) return { dropped: [] };
  let same = new Set();
  if (localClient) {
    try {
      const paths = candidates.map((i) => i.path);
      const [cloud, local] = await Promise.all([client.resolvePaths(paths), localClient.resolvePaths(paths)]);
      for (const p of paths) {
        const c = cloud.get(p),
          l = local.get(p);
        if (c && l && c.id === l.id) same.add(p);
      }
    } catch (e) {
      log(
        `Local CM not reachable for the "already on your machine" check (${e.message}). Using the list of Sitecore product folders instead.`,
      );
      same = new Set(candidates.filter((i) => isShipped(i.path)).map((i) => i.path));
    }
  } else {
    same = new Set(candidates.filter((i) => isShipped(i.path)).map((i) => i.path));
  }
  const dropped = plan.includes.filter((i) => same.has(i.path));
  plan.includes = plan.includes.filter((i) => !same.has(i.path));
  plan.summary = { total: plan.includes.length };
  for (const i of plan.includes) plan.summary[i.kind] = (plan.summary[i.kind] || 0) + 1;
  return { dropped };
}

/** Media library items referenced by pages are pulled only when the profile says { dependencies: { media: true } }. */
// Media is synced only when switched on ("Include media"). Profiles without the setting get no media.
function includesMedia(profile) {
  return !!(profile && profile.dependencies && profile.dependencies.media === true);
}

async function planSync(
  client,
  profile,
  { mode = 'full', projectRoot, since, log: logOut = () => {}, localClient = null, signal = null } = {},
) {
  if (signal) {
    client.signal = signal;
    if (localClient) localClient.signal = signal;
  }
  // Every progress line is also a cancel checkpoint.
  const log = (...a) => {
    throwIfAborted(signal);
    logOut(...a);
  };
  throwIfAborted(signal);
  if (!profile.selections || !profile.selections.length) throw new Error('Select at least one item to sync.');
  // Everything a page needs is always brought. Older profiles may still carry switches that
  // turned some of it off; those are ignored, because a partial set can't be pushed.
  const depOpts = {
    ...DEFAULT_DEP_OPTIONS,
    ...(profile.dependencies || {}),
    templates: true,
    renderings: true,
    datasources: true,
    media: includesMedia(profile),
    projectOnly: false,
    languages: [profile.language || 'en'],
  };

  let changed = null;
  let deletions = null;
  const languageNotices = [];
  const changedByLanguage = {};
  let scanSet = profile.selections;
  let sinceUsed = null;
  if (mode === 'delta') {
    sinceUsed = since || (projectRoot && getLastSync(projectRoot, profile.name));
    if (!sinceUsed) throw new Error('No previous sync recorded for this profile. Run a full sync first.');
    log(`Looking for items changed since ${sinceUsed}`);
    let languages = null;
    try {
      languages = await client.listLanguages();
    } catch {
      languages = null;
    }
    if (languages && languages.length > 1)
      log(`Checking changes in ${languages.length} languages: ${languages.join(', ')}`);
    changed = await findChangedItems(client, profile.selections, sinceUsed, {
      log,
      languages,
      notices: languageNotices,
    });
    for (const c of changed)
      for (const l of c.languages && c.languages.length ? c.languages : ['any'])
        changedByLanguage[l] = (changedByLanguage[l] || 0) + 1;
    log(
      `${changed.length} changed item(s) found${
        Object.keys(changedByLanguage).length
          ? ` (${Object.entries(changedByLanguage)
              .map(([l, n]) => `${l} ${n}`)
              .join(', ')})`
          : ''
      }`,
    );
    const manifest = projectRoot && loadManifest(projectRoot, profile.name);
    if (manifest) {
      try {
        deletions = await detectByIndex(client, manifest, profile.selections, { log });
        for (const m of deletions.moved)
          if (!changed.some((c) => c.id === m.id)) changed.push({ id: m.id, path: m.path, updated: 'moved' });
        if (deletions.deleted.length)
          log(`${deletions.deleted.length} item(s) were deleted in the cloud since the last sync.`);
        if (deletions.moved.length)
          log(`${deletions.moved.length} item(s) were moved in the cloud; they will be synced to their new location.`);
      } catch (e) {
        log(`Could not check for cloud deletions (${e.message}).`);
        deletions = null;
      }
    }
    scanSet = changed.map((c) => ({ id: c.id, path: c.path, scope: 'SingleItem' }));
  }

  let deps = { dependencies: [], skipped: [], scanned: 0 };
  const anyDeps = depOpts.media || depOpts.datasources || depOpts.templates || depOpts.renderings;
  if (anyDeps && scanSet.length) {
    log('Discovering dependencies (datasources, media, ...)');
    // Delta runs scan only the changed items themselves.
    deps = await discoverDependencies(
      client,
      scanSet,
      mode === 'delta' ? { ...depOpts, deepScan: false } : depOpts,
      log,
    );
    log(
      `Scanned ${deps.scanned} item version(s): ${deps.dependencies.length} dependencies to add, ${deps.skipped.length} skipped`,
    );
  }

  const plan = buildPlan({
    selections: profile.selections,
    dependencies: deps.dependencies,
    changed,
    pushMode: profile.pushMode,
    includeAncestors: profile.includeAncestors !== false,
    overwriteDefinitions: !!(profile.dependencies && profile.dependencies.overwriteDefinitions),
  });
  const { dropped } = await pruneAlreadyLocal(client, localClient, plan, log);
  if (dropped.length)
    log(
      `${dropped.length} template(s), rendering(s) and folder(s) are already on your machine with the same ID (Sitecore defaults or your serialized items). Not pulling them.`,
    );
  const alreadyLocal = new Set(dropped.map((d) => d.path.toLowerCase()));
  return {
    mode,
    since: sinceUsed,
    plan,
    moduleJson: toModuleJson(plan),
    changed,
    dependencies: deps.dependencies.filter((d) => !alreadyLocal.has(d.path.toLowerCase())),
    skipped: [
      ...deps.skipped,
      ...dropped.map((d) => ({ path: d.path, category: d.kind, why: 'already on your machine' })),
    ],
    alreadyLocal: dropped.length,
    deletions,
    changedByLanguage,
    languageNotices,
  };
}

/**
 * Run the plan:
 *   pull (cloud) -> complete templates -> mask -> check against local -> resolve conflicts -> push (local)
 * Self-repairs during the push: missing templates are fetched, and path/ID conflicts the
 * check could not see are resolved, then the push is retried.
 *
 * Options:
 *   client        read-only Authoring API client (enables template completion and repair)
 *   onConflict    'ask' | 'replace' | 'skip' (falls back to profile.onConflict, then 'ask')
 *   onConflicts   async (conflicts) => ({ decision: 'replace'|'skip'|'cancel', remember })
 *   skipPush      dry run: pull, mask and check only. Nothing changes locally.
 *   skipPreflight don't snapshot the local CM before pushing (conflicts are then handled at push time)
 */
async function executeSync(
  project,
  profile,
  planned,
  {
    onEvent = () => {},
    signal,
    dotnet,
    skipPush = false,
    allowRemoteTarget = false,
    client = null,
    onConflict,
    onConflicts,
    skipPreflight = false,
    maxRepairs = 25,
    localClient = null,
    fetchLocal = null,
  } = {},
) {
  const emit = (e) => onEvent({ at: new Date().toISOString(), ...e });
  const log = (message, level = 'info') => emit({ type: 'log', message, level });
  let pushing = false;
  // Starting a step is a cancel checkpoint; API calls and CLI runs also stop on cancel.
  const step = (id, status, detail) => {
    if (status === 'running') throwIfAborted(signal);
    if (id === 'push' && status === 'running') pushing = true;
    emit({ type: 'step', id, status, detail });
  };
  if (signal) {
    if (client) client.signal = signal;
    if (localClient) localClient.signal = signal;
  }
  throwIfAborted(signal);
  const startedAt = new Date().toISOString();
  const warnings = [];
  const warn = (m) => {
    warnings.push(m);
    log(m, 'warn');
  };
  const issues = [];
  const issue = (i) => issues.push({ severity: 'warning', ...i });
  const t0 = Date.now();

  assertSafeTargets(project, profile.source, profile.target, { allowRemoteTarget });
  if (!planned.plan.includes.length) {
    // Nothing to pull. Deletions found by the manifest check still apply, and there is still a report.
    log('No changed content to pull.');
    const del = planned.deletions;
    if (del && del.deleted.length) {
      if (skipPush) {
        for (const d of del.deleted)
          issues.push({
            type: 'deleted-in-cloud-pending',
            severity: 'info',
            path: d.path,
            id: d.id,
            items: d.items,
            detail: 'Deleted in the cloud since the last sync.',
            fix: 'A real sync will move it to your local Recycle Bin.',
          });
      } else {
        let api = null;
        if (localClient) {
          try {
            await localClient.resolvePaths(['/sitecore/content']);
            api = localClient;
          } catch {
            api = null;
          }
        }
        for (const d of del.deleted) {
          throwIfAborted(signal);
          const extra = d.items > 1 ? ` (with ${d.items - 1} item(s) under it)` : '';
          if (!api) {
            issues.push({
              type: 'deleted-in-cloud-manual',
              severity: 'warning',
              path: d.path,
              id: d.id,
              items: d.items,
              detail: `Deleted in the cloud${extra}; still local.`,
              fix: 'Delete it in the local Content Editor.',
            });
            continue;
          }
          const local = await api.resolveIds([d.id]);
          if (!local.get(d.id)) continue;
          await api.deleteItem(d.id);
          log(`Deleted in the cloud: moved local ${d.path}${extra} to the local Recycle Bin.`);
          issues.push({
            type: 'deleted-in-cloud',
            severity: 'info',
            path: d.path,
            id: d.id,
            items: d.items,
            detail: `Deleted in the cloud${extra}; moved to the local Recycle Bin.`,
            fix: 'To keep it, restore it from the Recycle Bin.',
          });
        }
        const manifest = loadManifest(project.root, profile.name);
        if (manifest)
          saveManifest(
            project.root,
            profile.name || 'Quick sync',
            mergeAfterDelta(
              manifest,
              { deletedAll: del.deletedAll || [], changed: [], moved: del.moved || [] },
              profile.selections,
            ),
          );
      }
    }
    for (const n of planned.languageNotices || [])
      issues.push({
        type: 'notice',
        severity: 'info',
        path: '',
        detail: n,
        fix: 'Nothing to do. If an item changed only in another language was missed, run a full sync.',
      });
    if (!skipPush)
      setLastSync(project.root, profile.name || 'adhoc', startedAt, { includes: 0, items: 0, mode: planned.mode });
    const report = {
      at: startedAt,
      durationMs: Date.now() - t0,
      status: 'completed',
      error: null,
      project: project.root,
      profile: profile.name || 'Quick sync',
      source: profile.source,
      target: profile.target,
      mode: planned.mode,
      dryRun: !!skipPush,
      counts: {
        includes: 0,
        pulledFiles: 0,
        alreadyLocal: planned.alreadyLocal || 0,
        conflicts: 0,
        deletedInCloud: issues.filter((i) => i.type.startsWith('deleted-in-cloud')).length,
        changedByLanguage: planned.changedByLanguage || {},
        skippedItems: 0,
      },
      issues,
    };
    report.file = saveReport(project.root, report);
    emit({ type: 'report', report });
    emit({ type: 'done', pulled: 0 });
    return { pulled: 0, conflicts: [], warnings, report, orphans: [] };
  }

  step('prepare', 'running');
  const ws = prepareWorkspace(project, planned.moduleJson, { sourceName: profile.source });
  const modulePath = path.join(ws.dir, 'DevSync.module.json');
  writeDefinitionPaths(
    modulePath,
    (planned.dependencies || []).filter((d) => d.category === 'template').map((d) => d.path),
  );
  step('prepare', 'done', ws.dir);

  // Every CLI run goes through here: fresh tokens in, refreshed tokens out, output kept for diagnosis.
  let recent = [];
  const cliLine = (line, kind) => {
    recent.push(line);
    if (recent.length > 600) recent = recent.slice(-300);
    log(line, kind === 'err' ? 'warn' : kind === 'cmd' ? 'cmd' : 'info');
  };
  // While a CLI run is silent, ask the side it talks to whether it still answers:
  // the local CM for anything with "-n <target>", the cloud environment otherwise.
  const probeFor = (args) => {
    const n = args.indexOf('-n');
    const name = n >= 0 ? args[n + 1] : null;
    const ep = name && resolveEndpoint(project.userJson, name);
    if (!ep || !ep.host) return null;
    const local = isLocalHost(ep.host);
    const fetchImpl = local ? fetchLocal || (localClient && localClient.fetch) || fetch : fetch;
    return {
      label: local
        ? `the local CM (${String(ep.host).replace(/^https?:\/\//, '')})`
        : `the cloud environment (${String(ep.host).replace(/^https?:\/\//, '')})`,
      check: async () => (await probeHost(ep.host, fetchImpl, 15000)).ok,
    };
  };
  const run = async (w, args) => {
    pushTokensInto(project, w);
    recent = [];
    try {
      await runCli(args, { cwd: w.dir, dotnet, onLine: cliLine, signal, probe: probeFor(args) });
    } finally {
      try {
        syncTokensBack(project, w);
      } catch {
        /* best effort */
      }
    }
  };
  const explain = (e, stage) => {
    const hint = explainCliFailure(recent, stage);
    // Put the line that says what went wrong in the message, not just "exited with code 1".
    const key = keyErrorLines(recent);
    if (e.hint || e.cliLines) return e;
    e.cliLines = key;
    const what = key.length ? key.join(' ') : e.message;
    if (hint) {
      e.hint = hint;
      e.message = `${hint} (${what})`;
    } else if (key.length) e.message = `${what} (${e.message})`;
    return e;
  };

  const tooOldError = (e) => {
    const err = new Error(
      'The CM timed out preparing this many items. Update the Sitecore CLI to 6.0.23 or later so DevSync can pull in smaller batches.',
    );
    err.hint = 'Run "dotnet tool update sitecore.cli" in the project folder, or select fewer items.';
    err.cliLines = keyErrorLines(recent);
    err.cause = e;
    return err;
  };

  // Conflict decisions: one answer per run, unless a policy is set.
  let policy = onConflict || profile.onConflict || 'ask';
  const handled = new Set();
  const keyOf = (c) => `${normPath(c.path)}|${c.localId}`;
  const decide = async (conflicts) => {
    if (policy === 'replace' || policy === 'skip') return policy;
    if (!onConflicts) {
      const list = conflicts.map((c) => `  ${c.path} (local ${c.localId}, cloud ${c.cloudId})`).join('\n');
      throw new Error(
        `Local items have the same path as cloud items but different IDs:\n${list}\nChoose how to handle them (replace or skip) and sync again.`,
      );
    }
    step('check', 'waiting', `${nOf(conflicts.length, 'conflict')}: waiting for your choice`);
    const answer = await onConflicts(conflicts);
    const decision = answer && answer.decision;
    if (decision !== 'replace' && decision !== 'skip')
      throw new CancelledError('Cancelled. Nothing was pushed to the local CM.');
    policy = decision; // asked once per run; "remember" also stores it on the profile
    return decision;
  };

  // Is the local Authoring API usable? (checked once; falls back to SCS-only handling)
  let localApi = null;
  const getLocalApi = async () => {
    if (localApi !== null) return localApi || null;
    localApi = false;
    if (!localClient) return null;
    try {
      await localClient.resolvePaths(['/sitecore/content']);
      localApi = localClient;
    } catch (e) {
      if (isCancelled(e)) throw e;
      warn(`Could not use the local CM's Authoring API (${e.message}). Falling back to serialization-only checks.`);
      issue({
        type: 'notice',
        severity: 'info',
        path: '',
        detail: `Local CM API not reachable, so conflicts were handled by serialization only.`,
        fix: 'Run Check setup.',
        more: e.message,
      });
    }
    return localApi || null;
  };

  const duplicateHelp = (conflicts) =>
    `Your local CM has duplicate item names at: ${conflicts.map((c) => `${c.path} (local ID ${c.localId})`).join('; ')}. Delete the local item(s) with those IDs in the local Content Editor, then sync again. (DevSync couldn't reach the local Authoring API to do it for you. In the desktop app it uses your CLI login; check that https://xmcloudcm.localhost opens without a certificate warning.)`;

  const resolve = async (conflicts, decision) => {
    conflicts.forEach((c) => handled.add(keyOf(c)));
    if (decision === 'skip') {
      const r = skipInWorkspace(ws, conflicts);
      warn(
        `Skipped ${conflicts.length} conflicting path(s) (${r.removedFiles} cloud item(s) not pushed). Your local versions were kept: ${conflicts.map((c) => c.path).join(', ')}`,
      );
      for (const c of conflicts)
        issue({
          type: 'conflict-kept',
          path: c.path,
          id: c.localId,
          items: c.cloudItems,
          detail: 'Kept the local item (different ID); the cloud version was not pushed.',
          fix: 'Sync again and choose Replace to get it.',
          more: `local ID ${c.localId}`,
        });
      return;
    }
    // Replace. Back up the local subtrees first (best effort: duplicates can make SCS refuse).
    const api = await getLocalApi();
    try {
      const snapMod = {
        namespace: 'DevSync',
        items: {
          includes: conflicts.map((c, i) => ({
            name: `b${String(i).padStart(3, '0')}`,
            path: c.path,
            scope: 'ItemAndDescendants',
            allowedPushOperations: 'CreateOnly',
          })),
        },
      };
      const bws = prepareWorkspace(project, snapMod, { sourceName: profile.target, dirName: 'backup-snapshot' });
      await run(bws, ['sitecore', 'ser', 'pull', '-n', profile.target]);
      const backup = backupConflicts(project.root, conflicts, readTree(bws.itemsDir));
      log(`Backed up ${backup.files} local item(s) to ${backup.dir}`);
    } catch (e) {
      if (!api) {
        if (collisionsFromOutput(recent).length) {
          e.message = duplicateHelp(conflicts);
          throw e;
        }
        throw explain(e, 'snapshot');
      }
      warn(
        `File backup skipped (${e.hint || 'serialization refused these paths'}). Removed local items go to the local Recycle Bin, so you can restore them from there.`,
      );
    }
    if (api) {
      // Precise: remove exactly the conflicting local item by ID, even when names are duplicated.
      for (const c of conflicts) {
        await api.deleteItem(c.localId);
        log(`Moved local ${c.path} (${c.localId}) and its children to the local Recycle Bin.`);
        issue({
          type: 'conflict-replaced',
          severity: 'info',
          path: c.path,
          id: c.localId,
          items: c.localItems,
          detail: 'Replaced the local item (different ID) with the cloud one.',
          fix: 'Undo: restore it from the local Recycle Bin.',
          more: `local ID ${c.localId}`,
        });
      }
      return;
    }
    // Serialization-only fallback: push each parent with the conflicting child left out.
    const original = new Map(conflicts.map((c) => [normPath(parentPath(c.path)), parentPath(c.path)]));
    const localIds = new Set(conflicts.map((c) => c.localId));
    const batches = batchParents(conflicts.map((c) => parentPath(c.path)));
    for (let i = 0; i < batches.length; i++) {
      const cws = prepareWorkspace(project, cleanupModule(batches[i], original), {
        sourceName: profile.target,
        dirName: `cleanup-${i}`,
      });
      try {
        await run(cws, ['sitecore', 'ser', 'pull', '-n', profile.target]);
        let removed = 0;
        for (const rec of readTree(cws.itemsDir).byPath.values())
          if (localIds.has(rec.id)) {
            fs.rmSync(rec.file, { force: true });
            removed++;
          }
        if (removed) await run(cws, ['sitecore', 'ser', 'push', '-n', profile.target]);
      } catch (e) {
        if (collisionsFromOutput(recent).length) {
          e.message = duplicateHelp(conflicts);
          throw e;
        }
        throw explain(e, 'cleanup');
      }
    }
    log(`Removed ${conflicts.length} conflicting local item(s) so the cloud versions can be pushed.`);
    for (const c of conflicts)
      issue({
        type: 'conflict-replaced',
        severity: 'info',
        path: c.path,
        id: c.localId,
        items: c.localItems,
        detail: 'Replaced the local item (different ID) with the cloud one.',
        fix: "A backup is in DevSync's backups folder.",
        more: `local ID ${c.localId}`,
      });
  };

  const wantTemplates = !!client;
  const unavailable = new Map(); // template id -> an item that needs it; exists in neither cloud nor local
  const closure = (forceIds = []) =>
    ensureTemplates({
      project,
      profile,
      client,
      ws,
      run,
      log: (m, l) => log(m, l),
      forceIds,
      localClient: localApi || null,
      isShipped,
      unavailable,
    });
  const orphans = [];
  const dropOrphans = (templateIds) => {
    const dropped = dropItemsUsingTemplates(ws, templateIds);
    if (!dropped.length) return 0;
    orphans.push(...dropped);
    const byTpl = new Map();
    for (const d of dropped) byTpl.set(d.template, [...(byTpl.get(d.template) || []), d.path]);
    for (const d of dropped)
      issue({
        type: 'orphan',
        path: d.path,
        id: d.id,
        templateId: d.template,
        items: d.items,
        detail: `Its template is missing in the cloud, so it can't be pushed${(d.items || 1) > 1 ? ` (with ${d.items - 1} below)` : ''}.`,
        fix: 'Change its template or delete it in the cloud.',
      });
    for (const [t, paths] of byTpl) {
      warn(
        `Skipped ${paths.join(', ')} (and anything under it): it uses template ${t}, which doesn't exist in the cloud environment, so the item is orphaned there. To fix: in the cloud Content Editor, search for ${t}. If nothing is found, the template was deleted, so change that item's template or delete the item.`,
      );
    }
    return dropped.length;
  };
  // Clones (see clones.js): before the push, clone links are removed from the YAML so SCS can save
  // every item and version in any order; after the push they are restored with a small second push.
  const unlinked = new Map(); // clone id -> { id, path, file, text }
  const brokenIds = new Set();
  let cloneRound = 0;
  const unlink = (it, keep = true) => {
    const text = fs.readFileSync(it.file, 'utf8');
    const stripped = stripCloneLink(text);
    if (stripped === text) return false;
    fs.writeFileSync(it.file, stripped);
    if (keep && !unlinked.has(it.id)) unlinked.set(it.id, { id: it.id, path: it.path, file: it.file, text });
    return true;
  };
  const braces = (ids) => ids.map((s) => `{${String(s).toUpperCase()}}`).join(', ');
  const markBroken = (c, gone) => {
    brokenIds.add(c.id);
    unlinked.delete(c.id);
    unlink(c, false);
    warn(
      `Clone ${c.path}: its source item ${braces(gone)} doesn't exist in the cloud, so it was synced as a regular item (without the clone link).`,
    );
    issue({
      type: 'broken-clone',
      path: c.path,
      id: c.id,
      detail: 'Clone of a missing item; synced as a regular item.',
      fix: 'Fix its __Source Item (Standard fields > Advanced) in the cloud.',
      more: `source ${braces(gone)}`,
    });
  };
  const prepareClones = async () => {
    for (let round = 0; round < 4; round++) {
      const items = readWorkspaceItems(ws.itemsDir);
      const clones = items.filter((i) => i.sources.length && !unlinked.has(i.id) && !brokenIds.has(i.id));
      if (!clones.length) return;
      const inWs = new Set(items.map((i) => i.id));
      let missing = [...new Set(clones.flatMap((c) => c.sources))].filter((s) => !inWs.has(s));
      const localHas = new Set();
      const api = missing.length ? await getLocalApi() : null;
      if (api) {
        const m = await api.resolveIds(missing).catch((e) => {
          if (isCancelled(e)) throw e;
          return new Map();
        });
        for (const s of missing) if (m.get(s)) localHas.add(s);
      }
      missing = missing.filter((s) => !localHas.has(s));
      const cloudHas = missing.length && client ? await client.resolveIds(missing, { thorough: true }) : new Map();
      for (const c of clones) {
        const gone = c.sources.filter((s) => !inWs.has(s) && !localHas.has(s) && !cloudHas.get(s));
        if (gone.length && (client || api)) {
          markBroken(c, gone);
          continue;
        }
        if (c.sources.every((s) => localHas.has(s))) continue; // the source is already local: nothing to order
        unlink(c);
      }
      const toPull = missing.filter((s) => cloudHas.get(s));
      if (!toPull.length) break;
      const using = (s) => clones.find((c) => c.sources.includes(s));
      const deps = toPull.map((s) => ({
        path: cloudHas.get(s).path,
        category: 'content',
        reason: `clone source of ${(using(s) || {}).path || 'a clone'}`,
      }));
      log(
        `Pulling ${deps.length} clone source item(s) that weren't in the selection: ${deps
          .slice(0, 5)
          .map((d) => d.path)
          .join(', ')}${deps.length > 5 ? '…' : ''}`,
      );
      await pullExtra({ project, profile, ws, run, deps, tag: `c${cloneRound++}` });
    }
    if (unlinked.size)
      log(
        `${unlinked.size} clone(s) will be pushed first without their clone link, and linked again once their source items are saved.`,
      );
  };
  const relinkClones = async () => {
    let list = [...unlinked.values()].filter((c) => !brokenIds.has(c.id));
    if (!list.length) return;
    step('push', 'running', `linking ${nOf(list.length, 'clone')}`);
    const notLinked = [];
    for (let round = 0; list.length && round < 10; round++) {
      const mod = {
        namespace: 'DevSync',
        items: {
          includes: list.map((c, i) => ({
            name: `k${String(i).padStart(4, '0')}`,
            path: c.path,
            scope: 'SingleItem',
            allowedPushOperations: 'CreateAndUpdate',
          })),
        },
      };
      const kws = prepareWorkspace(project, mod, { sourceName: profile.target, dirName: 'clone-links' });
      list.forEach((c, i) => {
        const d = path.join(kws.itemsDir, mod.items.includes[i].name);
        fs.mkdirSync(d, { recursive: true });
        fs.writeFileSync(path.join(d, path.basename(c.file)), c.text);
      });
      try {
        await run(kws, ['sitecore', 'ser', 'push', '-n', profile.target]);
        log(`Linked ${list.length} clone(s) to their source items.`);
        list = [];
      } catch (e) {
        if (isCancelled(e) || (signal && signal.aborted)) throw e;
        const bad = new Set(badClonesFromOutput(recent).map((c) => c.id));
        const failed = bad.size ? list.filter((c) => bad.has(c.id)) : list;
        notLinked.push(
          ...failed.map((c) => ({
            ...c,
            why: bad.size ? 'Sitecore still rejected the clone source' : keyErrorLines(recent, 1)[0] || e.message,
          })),
        );
        list = list.filter((c) => !failed.includes(c));
      }
    }
    for (const c of notLinked) {
      issue({
        type: 'clone-unlinked',
        path: c.path,
        id: c.id,
        detail: 'Synced, but not linked as a clone locally.',
        fix: 'Sync again; if it repeats, check its __Source Item.',
        more: c.why,
      });
    }
    if (notLinked.length)
      warn(
        `${notLinked.length} clone(s) were synced as regular items because their clone link could not be restored: ${notLinked
          .slice(0, 5)
          .map((c) => c.path)
          .join(', ')}${notLinked.length > 5 ? '…' : ''}`,
      );
  };
  // A clone SCS still refused during the push (e.g. no API to check sources): unlink it and retry.
  const repairClones = async (clones) => {
    const byId = new Map(readWorkspaceItems(ws.itemsDir).map((i) => [i.id, i]));
    let fixed = false;
    for (const c of clones) {
      const it = byId.get(c.id);
      if (it && !unlinked.has(c.id) && unlink(it)) {
        log(`Clone ${it.path}: its source isn't saved yet. Pushing it without the clone link first.`, 'warn');
        fixed = true;
      }
    }
    return fixed;
  };

  // "Filesystem integrity validation found errors in serialized files": SCS checks the item files
  // before every push. First let SCS repair them (ser validate --fix, which removes duplicate copies
  // of an item), then leave out any file it still rejects, and push again.
  let integrityRounds = 0;
  let transientRetries = 0;
  const repairIntegrity = async (output) => {
    integrityRounds++;
    if (integrityRounds === 1) {
      log(
        'SCS found problems in the prepared item files. Running "sitecore ser validate --fix" and pushing again.',
        'warn',
      );
      const before = readWorkspaceItems(ws.itemsDir);
      try {
        await run(ws, ['sitecore', 'ser', 'validate', '--fix']);
      } catch (err) {
        if (isCancelled(err)) throw err; /* still retry: --fix may exit 1 after fixing */
      }
      // --fix deletes files it can't place (an orphan whose parent isn't serialized, a duplicate copy).
      // An item whose every copy was deleted is not synced: say so instead of losing it silently.
      const left = new Set(readWorkspaceItems(ws.itemsDir).map((i) => i.id));
      const gone = before.filter((i) => !left.has(i.id));
      const tops = gone.filter(
        (g) => !gone.some((o) => o !== g && g.path.toLowerCase().startsWith(o.path.toLowerCase() + '/')),
      );
      for (const g of tops)
        issue({
          type: 'invalid-file',
          path: g.path,
          id: g.id,
          detail: "Not synced: its parent wasn't part of the sync.",
          fix: 'Select its parent too, then sync again.',
        });
      if (tops.length)
        warn(
          `SCS validation removed ${gone.length} item file(s) it couldn't place: ${tops
            .slice(0, 5)
            .map((g) => g.path)
            .join(', ')}${tops.length > 5 ? '…' : ''}`,
        );
      issue({
        type: 'notice',
        severity: 'info',
        path: '',
        detail: 'Repaired item files with "ser validate --fix" and retried.',
        fix: '',
      });
      return true;
    }
    if (integrityRounds === 2) {
      let files = invalidFilesFromOutput(output, ws.itemsDir);
      if (!files.length) {
        try {
          await run(ws, ['sitecore', 'ser', 'validate']);
        } catch (err) {
          if (isCancelled(err)) throw err;
        }
        files = invalidFilesFromOutput(recent, ws.itemsDir);
      }
      const byFile = new Map(readWorkspaceItems(ws.itemsDir).map((i) => [path.resolve(i.file).toLowerCase(), i]));
      const bad = files.map((f) => byFile.get(path.resolve(f).toLowerCase())).filter(Boolean);
      if (!bad.length) return false;
      const roots = [...new Set(bad.map((b) => b.path))];
      const removed = skipItems(ws, roots, ignorePathInModule);
      warn(
        `Left out ${roots.length} item(s) whose files SCS still rejects (${removed} file(s)): ${roots.slice(0, 5).join(', ')}${roots.length > 5 ? '…' : ''}`,
      );
      for (const b of bad)
        issue({
          type: 'invalid-file',
          path: b.path,
          id: b.id,
          detail: 'Not synced: the Sitecore CLI rejected its file.',
          fix: 'Check its name and path length in the cloud.',
        });
      return true;
    }
    return false;
  };
  const isTransient = (lines) =>
    /actively refused|ECONNRESET|socket hang up|timed out|The operation was canceled|502 Bad Gateway|503 Service Unavailable|504 Gateway/i.test(
      lines.join('\n'),
    );
  const waitFor = (ms, sig) =>
    new Promise((res, rej) => {
      const t = setTimeout(res, ms);
      if (sig)
        sig.addEventListener(
          'abort',
          () => {
            clearTimeout(t);
            rej(new CancelledError());
          },
          { once: true },
        );
    });
  // A big sync can time out while the CM prepares item metadata in one request. Then switch to
  // the CLI's progressive metadata pull (many small requests; CLI 6.0.23+), remember it for this
  // project, and run the same step again.
  const isMetadataTimeout = (e) =>
    !!(e && e.idle) ||
    /timed out|timeout|TaskCanceledException|The operation was canceled|504|Gateway Time-?out/i.test(recent.join('\n'));
  let progressiveTurnedOn = false;
  let progressiveTooOld = false;
  const tryProgressive = (e, w) => {
    if (!isMetadataTimeout(e) || workspaceSerialization(w, 'progressiveMetadataPull') !== undefined) return false;
    if (cliSupportsProgressive(project.root) === false) {
      progressiveTooOld = true;
      return false;
    }
    setWorkspaceSerialization(w, 'progressiveMetadataPull', true);
    try {
      setPref(project.root, 'progressiveMetadataPull', true);
    } catch {
      /* still retry this run */
    }
    progressiveTurnedOn = true;
    warn(
      'The CM took too long to prepare the item data. Retrying in smaller batches (progressive metadata pull); DevSync keeps this on for this project.',
    );
    return true;
  };
  let conflictsFound = [];
  let decisionTaken = null;

  try {
    // 1. Pull from the cloud. Duplicate sibling names in the cloud are excluded and reported.
    step('pull', 'running', profile.source);
    for (let attempt = 0; ; attempt++) {
      try {
        await run(ws, ['sitecore', 'ser', 'pull', '-n', profile.source]);
        break;
      } catch (e) {
        if (isCancelled(e) || (signal && signal.aborted)) throw e;
        if (tryProgressive(e, ws)) {
          step('pull', 'running', 'smaller batches');
          fs.rmSync(ws.itemsDir, { recursive: true, force: true });
          continue;
        }
        if (progressiveTooOld) throw tooOldError(e);
        const cols = collisionsFromOutput(recent);
        if (!cols.length || attempt >= 5) throw explain(e, 'pull');
        for (const c of cols) {
          ignorePathInModule(modulePath, c.path);
          warn(
            `The cloud has two items at ${c.path} (${c.ids.join(', ')}). SCS can't serialize duplicate names, so this path is skipped. Rename one of them in the cloud to sync it.`,
          );
          issue({
            type: 'cloud-duplicate',
            path: c.path,
            id: c.ids.join(', '),
            detail: 'Two cloud items share this path; not synced.',
            fix: 'Rename or delete one of them in the cloud.',
          });
        }
        fs.rmSync(ws.itemsDir, { recursive: true, force: true });
      }
    }
    // 2. Every pulled item's template (and base templates) must be there, whatever the scan limits.
    const skippedMedia = new Set(
      (planned.skipped || []).filter((x) => x.why === 'media turned off').map((x) => String(x.path).toLowerCase()),
    );
    for (const n of planned.languageNotices || [])
      issue({
        type: 'notice',
        severity: 'info',
        path: '',
        detail: n,
        fix: 'Nothing to do. If an item changed only in another language was missed, run a full sync.',
      });
    await getLocalApi();
    if (client) {
      step('pull', 'running', 'checking references in all languages');
      try {
        const refAdded = await ensureReferences({
          project,
          profile,
          client,
          ws,
          run,
          localClient: localApi || null,
          isShipped,
          log: (m) => log(m),
          includeMedia: includesMedia(profile),
          onSkippedMedia: (paths) => paths.forEach((p) => skippedMedia.add(String(p).toLowerCase())),
        });
        if (refAdded) log(`Added ${refAdded} include(s) for items referenced in other languages or beyond the scan.`);
      } catch (e) {
        warn(`Could not check references in other languages (${e.message}).`);
      }
    }
    if (skippedMedia.size) {
      log(`Media turned off: ${skippedMedia.size} referenced media item(s) were not pulled.`);
      issue({
        type: 'media-skipped',
        severity: 'info',
        path: '/sitecore/media library',
        detail: `${skippedMedia.size} media item${skippedMedia.size === 1 ? '' : 's'} not synced (Include media is off).`,
        fix: 'Switch on Include media when you need them.',
      });
    }
    if (wantTemplates) {
      step('pull', 'running', 'checking templates of every pulled item');
      const added = await closure();
      if (added) log(`Added ${added} template include(s) found by checking every pulled item.`);
      if (unavailable.size && localApi) {
        const local = await localApi.resolveIds([...unavailable.keys()]).catch(() => null);
        if (local) dropOrphans([...unavailable.keys()].filter((t) => !local.get(t)));
      }
    }
    // Languages: the local CM needs a language definition for every language the content uses.
    if (client) {
      try {
        const lang = await ensureLanguages({ project, profile, client, ws, run, localClient: localApi || null });
        for (const l of lang.added) {
          log(`Adding language ${l} to your local CM (the content has ${l} versions).`);
          issue({
            type: 'language-added',
            severity: 'info',
            path: `/sitecore/system/Languages/${l}`,
            detail: `Added the ${l} language locally.`,
            fix: '',
          });
        }
        for (const l of lang.unknown)
          issue({
            type: 'language-check',
            path: `/sitecore/system/Languages/${l}`,
            detail: `Couldn't check the ${l} language locally.`,
            fix: "If it doesn't show, add it in Control Panel > Globalization.",
          });
        if (lang.languages && lang.languages.size > 1)
          log(`Pulled content languages: ${[...lang.languages.entries()].map(([l, n]) => `${l} (${n})`).join(', ')}`);
      } catch (e) {
        warn(`Could not check languages (${e.message}).`);
      }
    }
    let pulled = countYaml(ws.itemsDir);
    step('pull', 'done', nOf(pulled, 'item file'));

    // Cloud deletions: compare with the item-ID manifest of the last successful sync.
    const manifest = loadManifest(project.root, profile.name);
    let deletions = planned.deletions || null;
    if (!deletions && manifest && client && planned.mode !== 'delta') {
      try {
        deletions = await detectAfterPull(client, manifest, ws.itemsDir, profile.selections);
      } catch (e) {
        warn(`Could not check for cloud deletions (${e.message}).`);
      }
    }
    if (planned.mode === 'delta' && !manifest)
      log('Deletion detection starts after your next full sync (it needs a list of previously synced items).');
    if (deletions && deletions.deleted.length) {
      log(
        `${deletions.deleted.length} previously synced item(s) no longer exist in the cloud: ${deletions.deleted.map((d) => d.path).join(', ')}`,
        'warn',
      );
    }

    // 3. Mask personal data before anything reaches the local CM.
    const maskOpts = { ...DEFAULT_MASK_OPTIONS, ...(profile.mask || {}) };
    if (maskOpts.enabled) {
      step('mask', 'running');
      const r = maskDirectory(ws.itemsDir, maskOpts);
      step('mask', 'done', `${r.changes} value(s) masked in ${r.files} file(s)`);
    } else step('mask', 'skipped');

    // Clones: pull sources that are missing, and unlink clones whose source is pushed in this run.
    await prepareClones();

    // 4. Check: does the local CM have items at the same paths with different IDs?
    if (!skipPreflight) {
      step('check', 'running', 'comparing with your local CM');
      const cloudTree = readTree(ws.itemsDir);
      const api = await getLocalApi();
      let localTree = null;
      if (api) {
        const paths = [...cloudTree.byPath.values()].map((r) => r.path);
        const found = await api.resolvePaths(paths);
        localTree = { byPath: new Map() };
        for (const [p, it] of found) if (it) localTree.byPath.set(normPath(p), { id: it.id, path: p });
      } else {
        const currentModule = JSON.parse(fs.readFileSync(modulePath, 'utf8'));
        const snap = prepareWorkspace(project, currentModule, {
          sourceName: profile.target,
          dirName: 'local-snapshot',
        });
        try {
          await run(snap, ['sitecore', 'ser', 'pull', '-n', profile.target]);
          localTree = readTree(snap.itemsDir);
        } catch (e) {
          if (!collisionsFromOutput(recent).length) throw explain(e, 'snapshot');
          warn(
            'The local CM has duplicate item names under the selected paths, so the pre-check was skipped. Conflicts will be handled during the push.',
          );
        }
      }
      if (localTree) {
        conflictsFound = findConflicts(cloudTree, localTree);
        if (conflictsFound.length) {
          log(`${conflictsFound.length} local item(s) have the same path as a cloud item but a different ID.`, 'warn');
          for (const c of conflictsFound) log(`  ${c.path}: local ${c.localId}, cloud ${c.cloudId}`, 'warn');
        }
      }
      if (conflictsFound.length && !skipPush) {
        decisionTaken = await decide(conflictsFound);
        await resolve(conflictsFound, decisionTaken);
        step(
          'check',
          'done',
          `${nOf(conflictsFound.length, 'conflict')}: ${decisionTaken === 'replace' ? 'replaced local' : 'kept local'}`,
        );
      } else
        step(
          'check',
          'done',
          conflictsFound.length ? `${nOf(conflictsFound.length, 'conflict')} found` : 'no conflicts',
        );
    } else step('check', 'skipped');

    // 5. Push to the local CM, repairing what the CM reports.
    if (skipPush) {
      step('push', 'skipped', 'dry run: nothing changed locally');
      if (conflictsFound.length)
        warn(`Dry run: ${conflictsFound.length} conflict(s) would need a decision (replace or skip) on a real sync.`);
      for (const d of (deletions && deletions.deleted) || [])
        issue({
          type: 'deleted-in-cloud-pending',
          severity: 'info',
          path: d.path,
          id: d.id,
          items: d.items,
          detail: 'Deleted in the cloud since the last sync.',
          fix: 'A real sync will move it to your local Recycle Bin.',
        });
      for (const c of conflictsFound)
        issue({
          type: 'conflict-pending',
          severity: 'info',
          path: c.path,
          id: c.localId,
          items: c.localItems,
          detail: 'Local item with a different ID at this path.',
          fix: 'A real sync asks whether to replace it.',
          more: `local ID ${c.localId}`,
        });
    } else {
      step('push', 'running', profile.target);
      for (let attempt = 0; ; attempt++) {
        try {
          await run(ws, ['sitecore', 'ser', 'push', '-n', profile.target]);
          break;
        } catch (e) {
          if (isCancelled(e) || (signal && signal.aborted)) throw e;
          if (attempt >= maxRepairs) throw explain(e, 'push');
          const ids = missingTemplatesFromOutput(recent);
          const cols = collisionsFromOutput(recent);
          const clones = badClonesFromOutput(recent);
          const integrity = /Filesystem integrity validation found errors/i.test(recent.join('\n'));
          if (integrity && !ids.length && !cols.length) {
            step('push', 'running', 'repairing item files');
            if (!(await repairIntegrity(recent.slice()))) throw explain(e, 'push');
          } else if (tryProgressive(e, ws)) {
            step('push', 'running', 'smaller batches');
          } else if (isTransient(recent) && transientRetries < 2) {
            transientRetries++;
            log(
              `The local CM didn't answer (${keyErrorLines(recent, 1)[0] || e.message}). Retrying the push in ${5 * transientRetries}s…`,
              'warn',
            );
            step('push', 'running', 'waiting for the local CM');
            await waitFor(5000 * transientRetries, signal);
          } else if (clones.length && !ids.length && !cols.length) {
            step('push', 'running', 'fixing clones');
            if (!(await repairClones(clones))) throw explain(e, 'push');
          } else if (ids.length && client) {
            log(`Local CM is missing template(s) ${ids.join(', ')}. Pulling them and retrying.`, 'warn');
            step('push', 'running', 'adding missing templates');
            const added = await closure(ids);
            if (!added) {
              const dropped = dropOrphans(ids);
              if (!dropped) {
                e.message = `Local CM is missing template(s) ${ids.join(', ')}, and they don't exist in the cloud either. ${e.message}`;
                throw e;
              }
            }
          } else if (cols.length) {
            const cloudTree = readTree(ws.itemsDir);
            const fresh = cols
              .map((c) => conflictFromCollision(c, cloudTree))
              .filter((c) => c.cloudId !== c.localId && !handled.has(keyOf(c)));
            if (!fresh.length) throw explain(e, 'push');
            log(`Push found ${fresh.length} more conflict(s): ${fresh.map((c) => c.path).join(', ')}`, 'warn');
            const decision = await decide(fresh);
            decisionTaken = decisionTaken || decision;
            conflictsFound.push(...fresh);
            step('push', 'running', 'resolving conflicts');
            await resolve(fresh, decision);
          } else {
            if (ids.length) e.message = `Local CM is missing template(s) ${ids.join(', ')}. ${e.message}`;
            throw explain(e, 'push');
          }
          pulled = countYaml(ws.itemsDir);
          step('push', 'running', `retrying (${attempt + 1})`);
        }
      }
      await relinkClones();
      step('push', 'done');

      // Apply cloud deletions locally: only items DevSync synced (same ID), to the Recycle Bin.
      if (deletions && deletions.deleted.length) {
        step('push', 'running', 'removing items deleted in the cloud');
        const api = await getLocalApi();
        for (const d of deletions.deleted) {
          const extra = d.items > 1 ? ` (with ${d.items - 1} item(s) under it)` : '';
          if (!api) {
            issue({
              type: 'deleted-in-cloud-manual',
              path: d.path,
              id: d.id,
              items: d.items,
              detail: `Deleted in the cloud${extra}; still local.`,
              fix: 'Delete it in the local Content Editor.',
            });
            continue;
          }
          try {
            const local = await api.resolveIds([d.id]);
            if (!local.get(d.id)) continue; // already gone locally
            await api.deleteItem(d.id);
            log(`Deleted in the cloud: moved local ${d.path}${extra} to the local Recycle Bin.`);
            issue({
              type: 'deleted-in-cloud',
              severity: 'info',
              path: d.path,
              id: d.id,
              items: d.items,
              detail: `Deleted in the cloud${extra}; moved to the local Recycle Bin.`,
              fix: 'To keep it, restore it from the Recycle Bin.',
            });
          } catch (e) {
            issue({
              type: 'deleted-in-cloud-manual',
              path: d.path,
              id: d.id,
              items: d.items,
              detail: 'Deleted in the cloud; removing it locally failed.',
              fix: 'Delete it in the local Content Editor.',
              more: e.message,
            });
          }
        }
        step('push', 'done');
      }
      // Remember what is now synced, for the next deletion check.
      const next =
        planned.mode === 'delta'
          ? manifest
            ? mergeAfterDelta(
                manifest,
                {
                  deletedAll: (deletions && deletions.deletedAll) || [],
                  changed: planned.changed || [],
                  moved: (deletions && deletions.moved) || [],
                },
                profile.selections,
              )
            : null
          : { items: itemsFromPulled(ws.itemsDir, profile.selections) };
      if (next) saveManifest(project.root, profile.name || 'Quick sync', next);
    }

    if (!skipPush)
      setLastSync(project.root, profile.name || 'adhoc', startedAt, {
        includes: planned.plan.includes.length,
        items: pulled,
        mode: planned.mode,
      });
    writeRunReport(ws, planned, pulled, { conflicts: conflictsFound, decision: decisionTaken, warnings });
    const report = finishReport('completed', null, pulled);
    // Pulled item files are only needed during the run. Free the disk space (dry runs keep them to inspect).
    if (!skipPush) cleanupWorkspaces(ws.base);
    emit({ type: 'done', pulled, conflicts: conflictsFound.length, warnings });
    return { pulled, workspace: ws.dir, conflicts: conflictsFound, decision: decisionTaken, warnings, orphans, report };
  } catch (err) {
    let e = err;
    if (isCancelled(e) || (signal && signal.aborted)) {
      if (!isCancelled(e)) e = new CancelledError();
      if (pushing && !/Nothing was pushed/.test(e.message))
        e.message =
          'Cancelled during the push. Items pushed before you cancelled stay in your local CM; run the sync again to finish.';
      issue({
        type: 'notice',
        severity: 'info',
        path: '',
        detail: e.message,
        fix: 'Run the sync again when you are ready.',
      });
      try {
        e.report = finishReport('cancelled', e.message, countYaml(ws.itemsDir));
      } catch {
        /* best effort */
      }
      emit({ type: 'cancelled', message: e.message });
      throw e;
    }
    issue({
      type: 'error',
      severity: 'error',
      path: '',
      detail: e.message,
      fix: e.hint || 'See the Log tab for the full output.',
    });
    try {
      e.report = finishReport('failed', e.message, countYaml(ws.itemsDir));
    } catch {
      /* best effort */
    }
    emit({ type: 'error', message: e.message });
    throw e;
  }

  function finishReport(status, error, pulledFiles) {
    if (progressiveTurnedOn && !issues.some((i) => i.type === 'progressive')) {
      issues.push({
        type: 'progressive',
        severity: 'info',
        path: '',
        detail: 'Timed out, so DevSync pulled in smaller batches (progressive metadata pull).',
        fix: 'Nothing to do. It stays on for this project.',
      });
    }
    const report = {
      at: startedAt,
      durationMs: Date.now() - t0,
      status,
      error,
      project: project.root,
      profile: profile.name || 'Quick sync',
      source: profile.source,
      target: profile.target,
      mode: planned.mode,
      dryRun: !!skipPush,
      counts: {
        includes: planned.plan.includes.length,
        pulledFiles,
        alreadyLocal: planned.alreadyLocal || 0,
        conflicts: conflictsFound.length,
        deletedInCloud: issues.filter((i) => i.type.startsWith('deleted-in-cloud')).length,
        changedByLanguage: planned.changedByLanguage || {},
        skippedItems: issues
          .filter((i) => ['orphan', 'cloud-duplicate', 'conflict-kept'].includes(i.type))
          .reduce((a, i) => a + (i.items || 1), 0),
      },
      issues,
    };
    report.file = saveReport(project.root, report);
    emit({ type: 'report', report });
    return report;
  }
}

/** Remove pulled item files from every DevSync workspace of this project (keeps reports and backups). */
function cleanupWorkspaces(base) {
  for (const d of fs.readdirSync(base, { withFileTypes: true })) {
    if (!d.isDirectory() || !/^(workspace|workspace-extra|local-snapshot|backup-snapshot|cleanup-\d+)$/.test(d.name))
      continue;
    fs.rmSync(path.join(base, d.name, 'items'), { recursive: true, force: true });
  }
}

function writeRunReport(ws, planned, pulled, extra = {}) {
  const report = {
    at: new Date().toISOString(),
    mode: planned.mode,
    since: planned.since,
    pulledFiles: pulled,
    includes: planned.plan.includes,
    skippedDependencies: planned.skipped,
    ...extra,
  };
  fs.writeFileSync(path.join(ws.base, 'last-run.json'), JSON.stringify(report, null, 2));
}

module.exports = { createSourceClient, createLocalClient, planSync, executeSync, isShipped };
