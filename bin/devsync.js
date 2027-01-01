#!/usr/bin/env node
'use strict';

/*
 * Headless DevSync: same engine as the desktop app, for scripts and onboarding.
 *
 *   devsync endpoints                        list endpoints from .sitecore/user.json
 *   devsync profiles                         list saved profiles
 *   devsync plan  --profile "Homepage"       show what would be pulled
 *   devsync run   --profile "Homepage"       pull from cloud and push to local
 *        [--delta] [--dry-run] [--on-conflict replace|skip] [--project <dir>]
 *        [--target <endpoint>]                 override the profile's target. A cloud target
 *                                              copies with the Content Transfer API and needs
 *                                              --confirm <target name>.
 *   devsync doctor                           check Docker, the local CM, the CLI and your login
 *
 * Auth: set DEVSYNC_CLIENT_ID and DEVSYNC_CLIENT_SECRET (environment automation client),
 * or leave them unset to reuse your "dotnet sitecore cloud login" session.
 * For a cloud target, DEVSYNC_TARGET_CLIENT_ID / DEVSYNC_TARGET_CLIENT_SECRET sign in to it.
 * The local CM's development certificate is trusted from the OS store or mkcert's rootCA.pem.
 */
const path = require('path');
const { loadProject } = require('../src/core/project');
const { listProfiles } = require('../src/core/profiles');
const { createSourceClient, createLocalClient, planSync, executeSync } = require('../src/core/sync');
const { executeCopy, isCloudTarget } = require('../src/core/copy');
const { runHealthCheck, formatChecks } = require('../src/core/doctor');
const { preflightLocal, preflightError } = require('../src/core/preflight');
const { createLocalFetch } = require('../src/core/localFetch');

const localFetch = createLocalFetch({ getConfiguredCa: () => process.env.DEVSYNC_LOCAL_CA || '' });

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      out[k] = v;
    } else out._.push(a);
  }
  return out;
}

async function main() {
  const a = args(process.argv.slice(2));
  const cmd = a._[0] || 'help';
  const project = loadProject(path.resolve(a.project || process.cwd()));

  if (cmd === 'endpoints') {
    for (const e of project.endpoints) console.log(`${e.isLocal ? 'local ' : 'cloud '} ${e.name.padEnd(20)} ${e.host}`);
    return;
  }
  if (cmd === 'profiles') {
    for (const p of listProfiles(project.root))
      console.log(`${p.name}  (${p.source} -> ${p.target}, ${p.selections.length} selection(s))`);
    return;
  }
  if (cmd === 'doctor') {
    const local = project.endpoints.find((e) => e.kind === 'local');
    const r = await runHealthCheck({
      project,
      target: a.target || (local && local.name),
      fetchLocal: localFetch,
      localClient: local ? createLocalClient(project, a.target || local.name, { fetchImpl: localFetch }) : null,
    });
    console.log(formatChecks(r));
    process.exitCode = r.healthy ? 0 : 1;
    return;
  }
  if (cmd === 'plan' || cmd === 'run') {
    const saved = listProfiles(project.root).find(
      (p) => p.name.toLowerCase() === String(a.profile || '').toLowerCase(),
    );
    if (!saved)
      throw new Error(
        `Profile "${a.profile}" not found. Save one from the desktop app first, or run "devsync profiles".`,
      );
    const profile = a.target ? { ...saved, target: String(a.target) } : saved;
    const copy = isCloudTarget(project, profile.target);
    const auth = process.env.DEVSYNC_CLIENT_ID
      ? { mode: 'automation', clientId: process.env.DEVSYNC_CLIENT_ID, clientSecret: process.env.DEVSYNC_CLIENT_SECRET }
      : { mode: 'cli' };
    const log = (m) => console.log(`  ${m}`);
    const client = createSourceClient(project, profile.source, auth, { log });
    // Ctrl+C stops cleanly: API calls stop and the Sitecore CLI process tree is killed.
    const ac = new AbortController();
    process.once('SIGINT', () => {
      console.error('\nCancelling…');
      ac.abort();
    });
    const targetClient = copy
      ? createSourceClient(project, profile.target, { mode: 'cli' })
      : createLocalClient(project, profile.target, { fetchImpl: localFetch });
    const planned = await planSync(client, profile, {
      mode: a.delta ? 'delta' : 'full',
      projectRoot: project.root,
      log,
      localClient: targetClient,
      signal: ac.signal,
    });
    console.log(`\nPlan: ${planned.plan.includes.length} include(s)`);
    for (const i of planned.plan.includes)
      console.log(`  [${i.kind.padEnd(9)}] ${i.scope.padEnd(18)} ${i.allowedPushOperations.padEnd(21)} ${i.path}`);
    if (cmd === 'plan') return;
    const onEvent = (e) => {
      if (e.type === 'log') console.log(e.level === 'cmd' ? `\n${e.message}` : `  ${e.message}`);
      if (e.type === 'step') console.log(`[${e.id}] ${e.status}${e.detail ? `: ${e.detail}` : ''}`);
    };
    if (!copy && !a['dry-run']) {
      const problems = await preflightLocal({ project, target: profile.target, fetchLocal: localFetch });
      if (problems.length) throw preflightError(problems);
    }
    if (copy) {
      // Writing to a cloud environment needs the target named back, exactly.
      if (a.confirm !== profile.target)
        throw new Error(`"${profile.target}" is a cloud environment. To copy into it, add --confirm ${profile.target}`);
      const targetAuth = process.env.DEVSYNC_TARGET_CLIENT_ID
        ? {
            mode: 'automation',
            clientId: process.env.DEVSYNC_TARGET_CLIENT_ID,
            clientSecret: process.env.DEVSYNC_TARGET_CLIENT_SECRET,
          }
        : { mode: 'cli' };
      const r = await executeCopy(project, profile, planned, {
        client,
        sourceAuth: auth,
        targetAuth,
        signal: ac.signal,
        onEvent,
      });
      console.log(`\nDone: ${r.copied} item(s) copied to ${profile.target}.`);
      return;
    }
    await executeSync(project, profile, planned, {
      signal: ac.signal,
      client,
      localClient: createLocalClient(project, profile.target, { fetchImpl: localFetch }),
      onConflict: a['on-conflict'],
      skipPush: !!a['dry-run'],
      onEvent,
    });
    console.log('\nDone.');
    return;
  }
  console.log(
    'Usage: devsync <endpoints|profiles|plan|run|doctor> [--profile <name>] [--target <endpoint>] [--confirm <target>] [--delta] [--dry-run] [--on-conflict replace|skip] [--project <dir>]',
  );
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  process.exit(1);
});
