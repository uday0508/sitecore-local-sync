'use strict';

/*
 * The DevSync "host": every request the UI (src/renderer) can make, in one place.
 * Shared by the Electron desktop app (src/main) and the VS Code extension (extension/),
 * so both front-ends behave identically. Platform-specific bits come in through `platform`:
 *
 *   platform.pickFolder()                  -> absolute path | null
 *   platform.settings.get() / .set(obj)    -> app settings (sync)
 *   platform.secrets.get(key) / .set(k,v)  -> encrypted store (async); get returns null if unavailable
 *   platform.fetchLocal                    -> fetch() that trusts the local CM's dev certificate
 *   platform.send(channel, payload)        -> push 'sync:event' / 'sync:conflicts' / 'ui:command' to the UI
 *   platform.openPath(p)                   -> reveal a folder
 *   platform.saveReportPath(defaultName)   -> chosen file path | null
 *   platform.revealFile(p)                 -> show a saved file (optional)
 *   platform.preferredProject()            -> project root to open first (optional; VS Code: the workspace)
 *   platform.onLoginExpired(root, err)     -> offer to log in again (optional)
 *   platform.dotnet                        -> path to dotnet (optional)
 *   platform.fetchCloud                    -> fetch() for cloud APIs (optional; default global fetch)
 *   platform.openExternal(url)             -> open the Sitecore sign-in page in the browser (optional)
 */
const fs = require('fs');
const path = require('path');
const { loadProject, resolveEndpoint } = require('../core/project');
const { listProfiles, saveProfile, deleteProfile, getLastSync } = require('../core/profiles');
const { createSourceClient, createLocalClient, planSync, executeSync } = require('../core/sync');
const { listProjects, listEnvironments, connectEnvironment, detectCloudForm } = require('../core/environments');
const { loginCommand, logoutCommand } = require('../core/cliForm');
const { tokenOrg, hostOrgKey, orgMismatch } = require('../core/orgs');
const { cliSessionProvider } = require('../core/auth');
const { projectDataDir, migrateLegacy, removeLegacy } = require('../core/paths');
const { toHtml, toCsv, loadLastReport } = require('../core/report');
const { runHealthCheck } = require('../core/doctor');
const { preflightLocal, preflightError } = require('../core/preflight');
const { guardUserJson } = require('../core/userJsonGuard');
const { runLogin } = require('../core/login');
const { runFix } = require('../core/fixes');
const { isCancelled } = require('../core/util');
const { decodeClaims } = require('../core/orgs');
const { executeCopy, isCloudTarget, looksLikeProduction } = require('../core/copy');

const SETTINGS_ALLOWED = ['lastSource', 'lastTarget', 'authMode', 'lastProfile', 'autoConnect', 'layout'];
// Pane sizes from the resizable separators: only known CSS variables with pixel values.
const LAYOUT_KEYS = ['--col-tree', '--col-sync', '--col-left', '--row-tree', '--tree-h'];
function cleanLayout(v) {
  if (!v || typeof v !== 'object') return {};
  return Object.fromEntries(
    Object.entries(v).filter(([k, x]) => LAYOUT_KEYS.includes(k) && /^\d{2,4}px$/.test(String(x))),
  );
}

function isLoginExpired(e) {
  return (
    !!e &&
    (e.code === 'LOGIN_EXPIRED' ||
      /login has expired|refresh token (was )?(corrupted|expired|invalid)|invalid refresh token|NotAuthenticated/i.test(
        String(e.message || e),
      ))
  );
}

function createHost(platform, factories = {}) {
  const make = {
    source: factories.createSourceClient || createSourceClient,
    local: factories.createLocalClient || createLocalClient,
    copy: factories.executeCopy || executeCopy,
    // Fast "is the local CM ready?" check. Needs a fetch that trusts the local certificate.
    preflight: factories.preflightLocal || (platform.fetchLocal ? preflightLocal : null),
    doctor: factories.runHealthCheck || runHealthCheck,
    login: factories.runLogin || runLogin,
    fix: factories.runFix || runFix,
  };
  const session = {
    project: null,
    client: null,
    sourceName: null,
    sourceAuth: null,
    orgHosts: [],
    abort: null,
    planned: null,
    plannedFor: null,
    running: null,
  };
  let pendingConflict = null;

  // While a preview or sync runs, nothing that changes its inputs is allowed (project, connection,
  // profiles), and only one run at a time. The UI locks the same controls; this is the backstop.
  function notWhileRunning() {
    if (session.running)
      throw new Error(
        `A ${session.running === 'plan' ? 'preview' : 'sync'} is running. Wait for it to finish or click Cancel.`,
      );
  }
  async function exclusive(kind, clients, fn) {
    notWhileRunning();
    session.running = kind;
    session.abort = new AbortController();
    for (const c of clients) if (c) c.signal = session.abort.signal;
    try {
      return await fn(session.abort.signal);
    } finally {
      for (const c of clients) if (c) c.signal = null; // the shared client must work again after a cancel
      session.abort = null;
      session.running = null;
    }
  }

  const needProject = () => {
    if (!session.project) throw new Error('Open a project first.');
    return session.project.root;
  };
  const credKey = (root, ep) => `${root}::${ep}`.toLowerCase();
  // The organization the CLI login belongs to (null when the token doesn't say).
  async function loginOrg() {
    try {
      const login =
        session.project.endpoints.find((e) => e.kind === 'login') ||
        session.project.endpoints.find((e) => e.kind === 'cloud') ||
        null;
      const ep = login && resolveEndpoint(session.project.userJson, login.name);
      return ep ? tokenOrg(await cliSessionProvider({ endpoint: ep }).getToken()) : null;
    } catch {
      return null;
    }
  }

  /**
   * "Connected · 0 site(s)": say why. Usually the CLI login is for another organization than the
   * environment's (the token works, but sees no content); otherwise the account lacks read access.
   */
  async function diagnoseNoSites(client, source) {
    const host = client.endpoint || '';
    let contentItems = null;
    try {
      const root = await client.getItemWithChildren({ path: '/sitecore/content' });
      contentItems = root ? (root.children || []).length : 0;
    } catch {
      contentItems = null;
    }
    let org = null;
    try {
      if (client.tokenProvider && client.tokenProvider.mode !== 'automation')
        org = tokenOrg(await client.tokenProvider.getToken());
    } catch {
      org = null;
    }
    const mismatch = orgMismatch(host, { orgHosts: session.orgHosts, org });
    const root = session.project.root;
    const login = loginCommand(root);
    const logout = logoutCommand(root);
    const envKey = hostOrgKey(host);
    const loggedIn = org && org.name ? `You're logged in to ${org.name}` : "You're logged in to another organization";
    let title;
    let detail;
    let canSwitch = true;
    if (mismatch) {
      title = `No sites visible in ${source}`;
      detail = `${loggedIn}; ${source} belongs to a different one.`;
    } else if (contentItems > 0) {
      title = `${source} has no sites`;
      detail = 'Browse the content tree below instead.';
      canSwitch = false;
    } else {
      title = `No content visible in ${source}`;
      detail = `${loggedIn === "You're logged in to another organization" ? 'Your login may be for another organization' : `${loggedIn}. It may not own ${source}`}, or you have no access.`;
    }
    const fix = canSwitch ? `Log in again and pick the organization that owns ${source}.` : '';
    const message = `${title}. ${detail}`;
    return {
      kind: 'no-sites',
      mismatch,
      org,
      envKey,
      contentItems,
      title,
      detail,
      message,
      fix,
      canSwitch,
      loginCommand: login,
      logoutCommand: logout,
    };
  }

  async function checkLocalReady(target) {
    if (!make.preflight || isCloudTarget(session.project, target)) return;
    const problems = await make.preflight({
      project: session.project,
      target,
      fetchLocal: platform.fetchLocal || fetch,
      checkCli: true,
      dotnet: platform.dotnet,
    });
    if (problems.length) throw preflightError(problems);
  }

  const localClientFor = (target) => make.local(session.project, target, { fetchImpl: platform.fetchLocal });
  // For a cloud target ("Copy to environment") the target's read-only Authoring client plays the
  // part of the local CM in planning: items it already has with the same ID are left out.
  const targetClientFor = (target) => {
    if (!isCloudTarget(session.project, target)) return localClientFor(target);
    try {
      return make.source(session.project, target, { mode: 'cli' });
    } catch {
      return null;
    }
  };
  const cliLog = (line, kind) =>
    platform.send('sync:event', {
      type: 'log',
      level: kind === 'err' ? 'warn' : kind === 'cmd' ? 'cmd' : 'info',
      message: line,
      at: new Date().toISOString(),
    });

  function takeRestored() {
    const r = session.restoredEndpoints || [];
    session.restoredEndpoints = [];
    return r;
  }
  function projectInfo() {
    const p = session.project;
    const legacy = migrateLegacy(p.root); // older versions wrote <project>/.devsync
    return {
      legacy: legacy.found ? { path: legacy.path, bytes: legacy.bytes } : null,
      lastReport: loadLastReport(p.root),
      loginCommand: loginCommand(p.root),
      loginId: loginId(p),
      restoredEndpoints: takeRestored(),
      root: p.root,
      endpoints: p.endpoints.map((e) =>
        e.kind === 'cloud' ? { ...e, looksProd: looksLikeProduction(e.name, e.host) } : e,
      ),
      hasUserJson: p.hasUserJson,
      hasToolManifest: p.hasToolManifest,
      profiles: listProfiles(p.root).map((pr) => ({ ...pr, lastSyncAt: getLastSync(p.root, pr.name) })),
    };
  }
  // Every (re)load first checks whether a CLI login dropped endpoints from user.json, and puts
  // them back (see userJsonGuard.js). The names restored are reported to the UI once.
  function load(root) {
    let g = { restored: [] };
    try {
      g = guardUserJson(root);
    } catch {
      /* user.json unreadable: loadProject reports it */
    }
    if (g.restored.length)
      session.restoredEndpoints = [...new Set([...(session.restoredEndpoints || []), ...g.restored])];
    return loadProject(root);
  }
  // Who is logged in (stable across token refreshes): the UI reconnects when this changes.
  function loginId(p) {
    try {
      const uj = p.userJson && p.userJson.endpoints ? p.userJson.endpoints : {};
      const key = Object.keys(uj).find((k) => /^(xmcloud|sitecoreai|cloud)$/i.test(k) && uj[k].accessToken);
      if (!key) return null;
      const c = decodeClaims(uj[key].accessToken);
      const org = Object.keys(c).find((k) => /org(anization)?_?id$/i.test(k));
      return c.sub ? `${c.sub}|${org ? c[org] : ''}` : null;
    } catch {
      return null;
    }
  }
  function openProject(root) {
    session.project = load(root);
    session.client = null;
    session.sourceName = null;
    session.planned = null;
    platform.settings.set({ lastProject: session.project.root });
    return projectInfo();
  }

  const handlers = {
    'settings:get': async () => platform.settings.get(),
    'settings:set': async (patch) => {
      const clean = Object.fromEntries(Object.entries(patch || {}).filter(([k]) => SETTINGS_ALLOWED.includes(k)));
      if ('layout' in clean) clean.layout = cleanLayout(clean.layout);
      return platform.settings.set(clean);
    },

    'project:last': async () => {
      notWhileRunning();
      const preferred = platform.preferredProject && (await platform.preferredProject());
      const { lastProject } = platform.settings.get();
      const root = [preferred, lastProject].find((r) => r && fs.existsSync(path.join(r, 'sitecore.json')));
      if (!root) return null;
      return openProject(root);
    },
    'project:pick': async () => {
      notWhileRunning();
      const root = await platform.pickFolder();
      if (!root) return null;
      return openProject(root);
    },
    'project:open': async ({ root }) => {
      notWhileRunning();
      return openProject(root);
    },
    'project:reload': async () => {
      notWhileRunning();
      session.project = load(needProject());
      return projectInfo();
    },
    'project:removeLegacy': async () => {
      notWhileRunning();
      removeLegacy(needProject());
      return true;
    },

    'creds:get': async ({ endpoint }) => {
      const raw = await platform.secrets.get(credKey(needProject(), endpoint));
      if (!raw) return null;
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    },

    'source:connect': async ({ source, auth = { mode: 'cli' }, remember }) => {
      needProject();
      notWhileRunning();
      session.project = load(session.project.root); // pick up a fresh CLI login
      try {
        const client = make.source(session.project, source, auth);
        const sites = await client.listSites();
        session.client = client;
        session.sourceName = source;
        session.sourceAuth = auth;
        if (auth.mode === 'automation' && remember) {
          await platform.secrets.set(
            credKey(session.project.root, source),
            JSON.stringify({ clientId: auth.clientId, clientSecret: auth.clientSecret }),
          );
        }
        const diagnosis = sites.length ? null : await diagnoseNoSites(client, source);
        return { sites, endpoint: client.endpoint, diagnosis };
      } catch (e) {
        if (isLoginExpired(e) && platform.onLoginExpired) platform.onLoginExpired(session.project.root, e);
        throw e;
      }
    },

    // Environment discovery through the official Sitecore CLI (runs in the project folder).
    'env:projects': async () => {
      const projects = await withLogin(() => listProjects(needProject(), { onLine: cliLog, dotnet: platform.dotnet }));
      session.orgHosts = [];
      return {
        projects,
        org: await loginOrg(),
        loginCommand: loginCommand(session.project.root),
        logoutCommand: logoutCommand(session.project.root),
      };
    },
    'env:list': async ({ projectId }) => {
      const envs = await withLogin(() =>
        listEnvironments(needProject(), projectId, { onLine: cliLog, dotnet: platform.dotnet }),
      );
      // Hosts known to be in the login's organization, to spot an environment from another one.
      session.orgHosts = [...new Set([...session.orgHosts, ...envs.map((e) => e.host).filter(Boolean)])];
      const current = session.sourceName && session.project.endpoints.find((e) => e.name === session.sourceName);
      const mismatch = current ? orgMismatch(current.host, { orgHosts: session.orgHosts }) : null;
      return { environments: envs, sourceInOtherOrg: mismatch ? session.sourceName : null };
    },
    // Sitecore CLI login run by DevSync itself, in the project folder. Returns at once; progress
    // (device code, sign-in URL, done/failed) arrives as 'login' events. switchOrg logs out first.
    'login:start': async ({ switchOrg = false } = {}) => {
      const root = needProject();
      const commands = { logout: logoutCommand(root), login: loginCommand(root) };
      if (session.login) {
        platform.send('sync:event', { type: 'login', ...session.loginState });
        return { ...commands, started: true, running: true };
      }
      await detectCloudForm(root, { dotnet: platform.dotnet }).catch(() => null);
      const ac = new AbortController();
      session.login = ac;
      const emit = (s) => {
        session.loginState = s;
        platform.send('sync:event', { type: 'login', ...s, at: new Date().toISOString() });
      };
      emit({ state: 'starting' });
      make
        .login(root, {
          switchOrg,
          dotnet: platform.dotnet,
          onLine: cliLog,
          onPrompt: (p) => emit({ state: 'waiting', ...p }),
          signal: ac.signal,
        })
        .then(() => {
          if (session.project && session.project.root === root) session.project = load(root);
          emit({ state: 'done' });
        })
        .catch((e) => emit(isCancelled(e) ? { state: 'cancelled' } : { state: 'failed', message: e.message }))
        .finally(() => {
          if (session.login === ac) session.login = null;
        });
      return { ...commands, started: true };
    },
    'login:cancel': async () => {
      if (session.login) session.login.abort();
      return true;
    },
    // Only Sitecore sign-in pages (the CLI's device-login URL).
    'login:open': async ({ url } = {}) => {
      if (!/^https:\/\/([a-z0-9-]+\.)*sitecorecloud\.io\//i.test(String(url || '')))
        throw new Error('Not a Sitecore sign-in URL.');
      if (platform.openExternal) await platform.openExternal(url);
      return true;
    },
    'env:connect': async ({ environmentId }) => {
      notWhileRunning();
      await withLogin(() =>
        connectEnvironment(needProject(), environmentId, { onLine: cliLog, dotnet: platform.dotnet }),
      );
      session.project = load(session.project.root);
      return projectInfo();
    },

    'tree:children': async ({ id, path: p, language }) => {
      if (!session.client) throw new Error('Connect to a source environment first.');
      return session.client.getItemWithChildren({ id, path: p, language });
    },
    // Find items under the current tree root: an item ID finds that item, other text matches names.
    'tree:search': async ({ text, root = '/sitecore/content' } = {}) => {
      if (!session.client) throw new Error('Connect to a source environment first.');
      const t = String(text || '').trim();
      const guid = t.replace(/[{}-]/g, '');
      if (/^[0-9a-f]{32}$/i.test(guid)) {
        const it = await session.client.getItemWithChildren({ id: guid });
        return { items: it ? [{ ...it, children: undefined }] : [], more: false };
      }
      const r = await session.client.getItemWithChildren({ path: root });
      return session.client.searchItems({ rootId: r && r.id, text: t });
    },

    'profiles:save': async ({ profile }) => {
      notWhileRunning();
      saveProfile(needProject(), profile);
      return projectInfo();
    },
    'profiles:delete': async ({ name }) => {
      notWhileRunning();
      deleteProfile(needProject(), name);
      return projectInfo();
    },

    'sync:plan': async ({ profile, mode, skipLocalCheck = false }) => {
      if (!session.client) throw new Error('Connect to a source environment first.');
      const send = (message) =>
        platform.send('sync:event', { type: 'log', level: 'info', message, at: new Date().toISOString() });
      const localClient = targetClientFor(profile.target);
      session.planned = null;
      // Before minutes of planning and pulling: is the local CM up and writable? (A dry run only
      // pulls, so it doesn't need the local CM.)
      if (!skipLocalCheck) await checkLocalReady(profile.target);
      return exclusive('plan', [session.client, localClient], async (signal) => {
        const planned = await planSync(session.client, profile, {
          mode,
          projectRoot: session.project.root,
          log: send,
          localClient,
          signal,
        });
        session.planned = planned;
        session.plannedFor = JSON.stringify(profile);
        return planned;
      });
    },

    // Conflict decisions: the engine asks, the UI answers through 'sync:resolve'.
    'sync:resolve': async ({ decision, remember }) => {
      if (pendingConflict) {
        const r = pendingConflict;
        pendingConflict = null;
        r({ decision, remember });
      }
      return true;
    },

    'sync:run': async ({ profile, dryRun, confirm, targetAuth, remember }) => {
      notWhileRunning();
      if (!session.planned || session.plannedFor !== JSON.stringify(profile))
        throw new Error('Settings changed since the preview. Click "Preview plan" again before syncing.');
      if (isCloudTarget(session.project, profile.target)) {
        // Writing to a cloud environment: only with the target named back as confirmation.
        if (dryRun) throw new Error('Dry run is for local syncs. Use "Preview first" to see what would be copied.');
        if (confirm !== profile.target) throw new Error(`Copying to "${profile.target}" needs your confirmation.`);
        if (profile.source === profile.target) throw new Error('The source and target are the same environment.');
        if (targetAuth && targetAuth.mode === 'automation' && remember) {
          await platform.secrets.set(
            credKey(session.project.root, profile.target),
            JSON.stringify({ clientId: targetAuth.clientId, clientSecret: targetAuth.clientSecret }),
          );
        }
        const planned = session.planned;
        return exclusive('sync', [session.client], (signal) =>
          make
            .copy(session.project, profile, planned, {
              client: session.client,
              sourceAuth: session.sourceAuth,
              targetAuth,
              signal,
              fetchImpl: platform.fetchCloud || fetch,
              onEvent: (e) => platform.send('sync:event', e),
            })
            .then((r) => ({ ...r, pulled: r.copied, copy: true })),
        );
      }
      if (!dryRun) await checkLocalReady(profile.target); // the plan may be old: Docker can stop in between
      const localClient = localClientFor(profile.target);
      return exclusive('sync', [session.client, localClient], (signal) =>
        executeSync(session.project, profile, session.planned, {
          client: session.client,
          localClient,
          dotnet: platform.dotnet,
          fetchLocal: platform.fetchLocal,
          skipPush: !!dryRun,
          signal,
          onConflicts: (conflicts) =>
            new Promise((resolve) => {
              pendingConflict = (answer) => {
                // "Remember" stores the choice on the saved profile, so next time it isn't asked.
                if (answer.remember && ['replace', 'skip'].includes(answer.decision)) {
                  const saved = listProfiles(session.project.root).find((p) => p.name === profile.name);
                  if (saved) saveProfile(session.project.root, { ...saved, onConflict: answer.decision });
                }
                resolve(answer);
              };
              platform.send('sync:conflicts', conflicts);
            }),
          onEvent: (e) => platform.send('sync:event', e),
        }).finally(() => {
          pendingConflict = null;
        }),
      );
    },

    'sync:cancel': async () => cancel(),

    // Is the local CM up? Called after connecting, so a stopped Docker shows up straight away.
    'preflight:run': async ({ target } = {}) => {
      needProject();
      if (!make.preflight || !target || isCloudTarget(session.project, target)) return { problems: [] };
      return {
        problems: await make.preflight({
          project: session.project,
          target,
          fetchLocal: platform.fetchLocal || fetch,
          checkCli: true,
          dotnet: platform.dotnet,
        }),
      };
    },

    // "Check setup": read-only, so it may run next to a sync.
    'doctor:run': async ({ source, target } = {}) => {
      const root = needProject();
      if (!session.running) session.project = load(root); // pick up a fresh login or endpoint
      const project = session.project;
      const locals = project.endpoints.filter((e) => e.kind === 'local');
      const tgt = (locals.find((e) => e.name === target) || locals[0] || {}).name;
      let localClient = null;
      try {
        localClient = tgt ? localClientFor(tgt) : null;
      } catch {
        localClient = null;
      }
      return make.doctor({
        project,
        source: source || session.sourceName,
        target: tgt,
        dotnet: platform.dotnet,
        fetchLocal: platform.fetchLocal || fetch,
        localClient,
      });
    },
    // One-click fixes from Check setup and the problem banner. One at a time; progress arrives as
    // 'fix' events and the commands' output in the log.
    'doctor:fix': async ({ id, target } = {}) => {
      const root = needProject();
      notWhileRunning();
      if (session.fixing) throw new Error('A fix is already running.');
      const project = session.project;
      const locals = project.endpoints.filter((e) => e.kind === 'local');
      const local = locals.find((e) => e.name === target) || locals[0] || null;
      const emit = (state, message) =>
        platform.send('sync:event', { type: 'fix', id, state, message, at: new Date().toISOString() });
      session.fixing = new AbortController();
      emit('running', '');
      try {
        const r = await make.fix(id, {
          root,
          dotnet: platform.dotnet,
          localHost: local ? local.host : null,
          localName: local ? local.name : 'local',
          fetchLocal: platform.fetchLocal || fetch,
          onLine: cliLog,
          onProgress: (m) => emit('running', m),
          signal: session.fixing.signal,
        });
        session.project = load(root); // a fix can change user.json or the tool manifest
        emit('done', r.message);
        return r;
      } catch (e) {
        emit('failed', e.message);
        throw e;
      } finally {
        session.fixing = null;
      }
    },
    'doctor:cancelFix': async () => {
      if (session.fixing) session.fixing.abort();
      return true;
    },
    'shell:open': async () => {
      await platform.openPath(projectDataDir(needProject()));
      return true;
    },
    'report:save': async ({ report }) => {
      const stamp = String(report.at).slice(0, 16).replace(/[:T]/g, '-');
      const file = await platform.saveReportPath(`devsync-report-${stamp}.html`);
      if (!file) return null;
      fs.writeFileSync(file, /\.csv$/i.test(file) ? toCsv(report) : toHtml(report));
      if (platform.revealFile) platform.revealFile(file);
      return file;
    },
  };

  async function withLogin(fn) {
    try {
      return await fn();
    } catch (e) {
      if (isLoginExpired(e) && platform.onLoginExpired && session.project)
        platform.onLoginExpired(session.project.root, e);
      throw e;
    }
  }

  function cancel() {
    if (pendingConflict) {
      const r = pendingConflict;
      pendingConflict = null;
      r({ decision: 'cancel' });
    }
    if (session.abort) session.abort.abort();
    return !!session.running;
  }

  /** Run one request. Never throws: the UI gets { ok, data } or { ok:false, error, cancelled, report }. */
  async function handle(channel, arg) {
    const fn = handlers[channel];
    if (!fn) return { ok: false, error: `Unknown request "${channel}".` };
    try {
      return { ok: true, data: await fn(arg || {}) };
    } catch (err) {
      return {
        ok: false,
        error: err.message,
        cancelled: !!err.cancelled,
        report: err.report || null,
        code: err.code || null,
      };
    }
  }

  return { handle, cancel, session, channels: Object.keys(handlers), isLoginExpired };
}

module.exports = { createHost, isLoginExpired, SETTINGS_ALLOWED };
