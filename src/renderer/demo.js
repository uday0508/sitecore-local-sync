'use strict';

/*
 * Demo mode: when the page runs without the Electron preload (window.devsync is missing),
 * install a mock API with a realistic SitecoreAI content tree. Good for sales demos and
 * UI work. It never touches a real environment.
 */
(function () {
  if (window.devsync) return;

  let n = 0;
  const id = () => (++n).toString(16).padStart(32, '0');
  const T = (name, template, children = [], extra = {}) => ({
    id: id(),
    name,
    template,
    children,
    updated: '20251101T090000Z',
    ...extra,
  });

  const tree = T('sitecore', 'Root', [
    T('content', 'Main section', [
      T('Acme', 'Headless Tenant', [
        T('Acme Global', 'Headless Site', [
          T('Home', 'Page', [
            T('Data', 'Page Data', [
              T('Hero Banner', 'Hero', [], { updated: '20251113T101500Z' }),
              T('Text 1', 'Text'),
            ]),
            T('Products', 'Page', [
              T('SitecoreAI Suite', 'Product Page', [], { updated: '20251112T080000Z' }),
              T('Personalize', 'Product Page'),
              T('Content Hub', 'Product Page'),
            ]),
            T('About Us', 'Page'),
            T('Contact', 'Page', [], { updated: '20251113T150000Z' }),
          ]),
          T('Data', 'Data Folder', [T('Promos', 'Folder', [T('Spring Promo', 'Promo'), T('Webinar Promo', 'Promo')])]),
          T('Media', 'Virtual Media Folder'),
          T('Settings', 'Settings'),
          T('Dictionary', 'Dictionary'),
          T('Presentation', 'Presentation'),
        ]),
        T('Acme India', 'Headless Site', [T('Home', 'Page', [T('Data', 'Page Data')])]),
      ]),
    ]),
    T('media library', 'Media library', [
      T('Project', 'Media folder', [
        T('Acme', 'Media folder', [T('hero-banner', 'Jpeg'), T('logo', 'Image'), T('brochure', 'Pdf')]),
      ]),
    ]),
    T('templates', 'Folder', [
      T('Project', 'Template Folder', [
        T('Acme', 'Template Folder', [T('Page', 'Template'), T('Hero', 'Template'), T('Promo', 'Template')]),
      ]),
    ]),
    T('layout', 'Layout', [
      T('Renderings', 'Folder', [
        T('Project', 'Folder', [T('Acme', 'Folder', [T('Hero', 'Json Rendering'), T('Promo', 'Json Rendering')])]),
      ]),
    ]),
    T('system', 'Main section'),
  ]);

  const byId = new Map();
  const byPath = new Map();
  (function index(node, parentPath) {
    node.path = parentPath ? `${parentPath}/${node.name}` : '/sitecore';
    byId.set(node.id, node);
    byPath.set(node.path.toLowerCase(), node);
    node.children.forEach((c) => index(c, node.path));
  })(tree, '');
  const shape = (x, kids) => ({
    id: x.id,
    name: x.name,
    path: x.path,
    template: x.template,
    hasChildren: x.children.length > 0,
    updated: x.updated,
    ...(kids ? { children: x.children.map((c) => shape(c, false)) } : {}),
  });

  let listener = () => {};
  const emit = (e) => listener({ at: new Date().toISOString(), ...e });
  const okr = (data) => Promise.resolve({ ok: true, data });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const profiles = [];
  const lastSync = {};

  const project = () => ({
    root: 'C:\\Projects\\acme-sitecoreai',
    hasUserJson: true,
    hasToolManifest: true,
    endpoints: [
      { name: 'xmCloud', host: 'https://xmclouddeploy-api.sitecorecloud.io/', isLocal: false, kind: 'login' },
      { name: 'prod', host: 'https://xmc-acme-prod.sitecorecloud.io', isLocal: false, kind: 'cloud', looksProd: true },
      { name: 'uat', host: 'https://xmc-acme-uat.sitecorecloud.io', isLocal: false, kind: 'cloud' },
      { name: 'local', host: 'https://xmcloudcm.localhost', isLocal: true, kind: 'local' },
    ],
    profiles: profiles.map((p) => ({ ...p, lastSyncAt: lastSync[p.name] || null })),
  });

  function ancestors(path) {
    const parts = path.split('/');
    const out = [];
    for (let i = 4; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
    return out;
  }

  function plan(profile, mode) {
    profile = { ...profile, dependencies: { templates: true, renderings: true, datasources: true, media: true } };
    const inc = [];
    const add = (path, scope, ops, kind, reason) => {
      if (!inc.some((i) => i.path.toLowerCase() === path.toLowerCase()))
        inc.push({ path, scope, allowedPushOperations: ops, kind, reason });
    };
    const deps = [];
    if (profile.dependencies.templates)
      deps.push(
        ['/sitecore/templates/Project/Acme/Page', 'template'],
        ['/sitecore/templates/Project/Acme/Hero', 'template'],
        ['/sitecore/templates/Project/Acme/Promo', 'template'],
      );
    if (profile.dependencies.renderings)
      deps.push(
        ['/sitecore/layout/Renderings/Project/Acme/Hero', 'layout'],
        ['/sitecore/layout/Renderings/Project/Acme/Promo', 'layout'],
      );
    if (profile.dependencies.media)
      deps.push(
        ['/sitecore/media library/Project/Acme/hero-banner', 'media'],
        ['/sitecore/media library/Project/Acme/logo', 'media'],
      );
    if (profile.dependencies.datasources)
      deps.push(['/sitecore/content/Acme/Acme Global/Data/Promos/Spring Promo', 'content']);
    let changed = null;
    let selections = profile.selections;
    if (mode === 'delta') {
      changed = [...byId.values()].filter(
        (x) =>
          x.updated > '20251110' &&
          profile.selections.some((s) => x.path.toLowerCase().startsWith(s.path.toLowerCase())),
      );
      selections = changed.map((c) => ({ path: c.path, scope: 'SingleItem' }));
    }
    const all = [
      ...selections.map((s) => [s.path, changed ? 'changed' : 'selection', s.scope]),
      ...deps.map(([p, k]) => [p, k, 'SingleItem']),
    ];
    for (const [p] of all)
      if (profile.includeAncestors)
        ancestors(p).forEach((a) => add(a, 'SingleItem', 'CreateOnly', 'ancestor', `parent of ${p}`));
    for (const [p, k, scope] of all) {
      const def = k === 'template' || k === 'layout';
      add(
        p,
        k === 'template' ? 'ItemAndDescendants' : scope || 'SingleItem',
        def
          ? profile.dependencies.overwriteDefinitions
            ? 'CreateAndUpdate'
            : 'CreateOnly'
          : k === 'selection' && profile.pushMode === 'mirror'
            ? 'CreateUpdateAndDelete'
            : 'CreateAndUpdate',
        k,
        k,
      );
    }
    const rank = (p) => (/\/templates/i.test(p) ? 0 : /\/layout/i.test(p) ? 1 : /media library/i.test(p) ? 2 : 3);
    inc.sort((a, b) => rank(a.path) - rank(b.path) || a.path.split('/').length - b.path.split('/').length);
    inc.forEach((i, k) => {
      i.name = `${String(k + 1).padStart(3, '0')}-${i.path.split('/').pop().replace(/\W+/g, '-')}`;
    });
    const summary = { total: inc.length };
    inc.forEach((i) => {
      summary[i.kind] = (summary[i.kind] || 0) + 1;
    });
    const skipped = [
      {
        path: '/sitecore/templates/System/Templates/Standard template',
        category: 'template',
        why: 'built into every CM',
      },
    ];
    return {
      mode,
      since: mode === 'delta' ? lastSync[profile.name] : null,
      changed,
      skipped,
      plan: { includes: inc, summary },
      alreadyLocal: 9,
      moduleJson: {
        namespace: 'DevSync',
        items: {
          includes: inc.map(({ name, path, scope, allowedPushOperations }) => ({
            name,
            path,
            scope,
            allowedPushOperations,
          })),
        },
      },
    };
  }

  let current = null;
  // Cancel works in the demo too: every wait is a checkpoint.
  let cancelled = false;
  const CANCEL = { cancelled: true };
  const cw = async (ms) => {
    await wait(ms);
    if (cancelled) throw CANCEL;
  };
  const cancellable = async (fn, arg) => {
    cancelled = false;
    try {
      return await fn(arg);
    } catch (e) {
      if (e !== CANCEL) throw e;
      const message = 'Cancelled. Nothing more was changed.';
      emit({
        type: 'report',
        report: {
          at: new Date().toISOString(),
          status: 'cancelled',
          source: arg.profile.source,
          target: arg.profile.target,
          mode: 'full',
          profile: arg.profile.name,
          counts: {},
          issues: [{ type: 'notice', severity: 'info', path: '', detail: message, fix: 'Sync again when ready.' }],
        },
      });
      emit({ type: 'cancelled', message });
      return { ok: false, error: message, cancelled: true };
    } finally {
      conflictResolve = null;
    }
  };
  let conflictListener = () => {};
  let conflictResolve = null;
  let conflictShown = false;
  let demoSettings = { lastSource: 'prod', lastTarget: 'local', authMode: 'cli' };
  window.devsync = {
    lastProject: () => okr(project()),
    getSettings: () => okr(demoSettings),
    setSettings: (patch) => {
      demoSettings = { ...demoSettings, ...patch };
      return okr(demoSettings);
    },
    pickProject: () => okr(project()),
    openProject: () => okr(project()),
    reloadProject: () => okr(project()),
    getCreds: () => okr(null),
    cloudProjects: async () => {
      await wait(300);
      return okr({ projects: [{ id: 'p1', name: 'Acme' }], org: { name: 'Acme Corp' } });
    },
    cloudEnvironments: async () => {
      await wait(300);
      return okr({
        environments: [
          { id: 'e1', name: 'prod', host: 'xmc-acme-prod.sitecorecloud.io', isProd: true },
          { id: 'e2', name: 'uat', host: 'xmc-acme-uat.sitecorecloud.io' },
        ],
        sourceInOtherOrg: null,
      });
    },
    preflight: async () => okr({ problems: [] }),
    startLogin: async () => {
      const ev = (e) => listener && listener({ type: 'login', ...e });
      setTimeout(
        () =>
          ev({
            state: 'waiting',
            code: 'QZRC-ZXBF',
            url: 'https://auth.sitecorecloud.io/activate?user_code=QZRC-ZXBF',
          }),
        300,
      );
      if (!window.__demoLoginHold) setTimeout(() => ev({ state: 'done' }), 2500);
      return okr({ login: 'dotnet sitecore cloud login', logout: 'dotnet sitecore cloud logout', started: true });
    },
    cancelLogin: async () => {
      if (listener) listener({ type: 'login', state: 'cancelled' });
      return okr(true);
    },
    openLoginPage: async () => okr(true),
    connectEnvironment: () => okr(project()),
    connect: async () => {
      await wait(500);
      return {
        ok: true,
        data: {
          sites: [
            { name: 'Acme Global', rootPath: '/sitecore/content/Acme/Acme Global' },
            { name: 'Acme India', rootPath: '/sitecore/content/Acme/Acme India' },
          ],
          endpoint: 'demo',
        },
      };
    },
    children: async ({ id: i, path }) => {
      await wait(120);
      const x = i ? byId.get(i) : byPath.get(String(path).toLowerCase());
      return okr(x ? shape(x, true) : null);
    },
    searchTree: async ({ text, root = '/sitecore/content' }) => {
      await wait(200);
      const t = String(text).trim().toLowerCase();
      const r = String(root).toLowerCase() + '/';
      const hits = [...byPath.values()]
        .filter((x) => String(x.path).toLowerCase().startsWith(r) && x.name.toLowerCase().includes(t))
        .sort((a, b) => a.path.split('/').length - b.path.split('/').length)
        .slice(0, 50);
      return okr({ items: hits.map((x) => shape(x, false)), more: false });
    },
    saveProfile: ({ profile }) => {
      const k = profiles.findIndex((p) => p.name === profile.name);
      if (k >= 0) profiles[k] = profile;
      else profiles.push(profile);
      return okr(project());
    },
    deleteProfile: ({ name }) => {
      const k = profiles.findIndex((p) => p.name === name);
      if (k >= 0) profiles.splice(k, 1);
      return okr(project());
    },
    plan: (arg) =>
      cancellable(async ({ profile, mode }) => {
        if (mode === 'delta' && !lastSync[profile.name])
          return { ok: false, error: 'No previous sync recorded for this profile. Run a full sync first.' };
        emit({ type: 'log', level: 'info', message: 'Discovering dependencies (datasources, media, ...)' });
        await cw(500);
        current = plan(profile, mode);
        emit({ type: 'log', level: 'info', message: `Plan ready: ${current.plan.includes.length} includes` });
        return okr(current);
      }, arg),
    runFix: async ({ id }) => {
      const ev = (m) => listener && listener({ type: 'fix', id, state: 'running', message: m });
      await wait(400);
      ev('Starting Docker Desktop…');
      await wait(900);
      ev('Waiting for Docker…');
      await wait(900);
      listener && listener({ type: 'fix', id, state: 'done', message: 'Done' });
      return okr({ message: 'Docker is running. Start your containers with ./up.ps1.' });
    },
    cancelFix: async () => okr(true),
    doctor: async () => {
      await wait(700);
      const checks = [
        { id: 'project', label: 'Project', status: 'ok', detail: 'C:\\Projects\\acme-sitecoreai' },
        { id: 'cli', label: 'Sitecore CLI', status: 'ok', detail: 'Version 6.0.23' },
        { id: 'plugins', label: 'CLI plugins', status: 'ok', detail: 'Serialization and XM Cloud plugins installed' },
        { id: 'login', label: 'Cloud login', status: 'ok', detail: 'Signed in (checked with "prod")' },
        { id: 'docker', label: 'Docker', status: 'ok', detail: 'acme-cm-1 is running' },
        {
          id: 'local-cm',
          label: 'Local CM',
          status: 'ok',
          detail: 'https://xmcloudcm.localhost answers · Authoring API works (2 sites)',
        },
        {
          id: 'base-image',
          label: 'CM base image',
          status: 'warn',
          detail: '47 days old (1-ltsc2022); the cloud runs the newest one.',
          fix: 'Run "docker compose pull", then ./up.ps1.',
        },
      ];
      return okr({ checks, summary: { ok: 6, warn: 1, fail: 0, skip: 0 }, healthy: true });
    },
    run: (arg) =>
      cancellable(async ({ profile, dryRun }) => {
        const step = (s, status, detail) => emit({ type: 'step', id: s, status, detail });
        if (profile.target !== 'local') {
          // Copy to a cloud environment (Content Transfer API).
          const n = current.plan.includes.reduce((a, i) => a + (i.scope === 'SingleItem' ? 1 : 6), 0);
          step('pull', 'running', 'exporting');
          emit({
            type: 'log',
            level: 'info',
            message: `Starting the export in https://xmc-acme-${profile.source}.sitecorecloud.io (${current.plan.includes.length} tree(s)).`,
          });
          await cw(900);
          step('pull', 'done', `${n} items exported`);
          step('check', 'running', 'uploading');
          for (let k = 1; k <= 4; k++) {
            await cw(250);
            step('check', 'running', `chunk ${k}/4`);
          }
          step('check', 'done', '4 chunks uploaded');
          step('push', 'running', 'importing');
          await cw(900);
          step('push', 'done', `${n} items imported`);
          emit({ type: 'log', level: 'info', message: `Import finished: ${n} of ${n} item(s) written to the target.` });
          const report = {
            at: new Date().toISOString(),
            status: 'completed',
            kind: 'copy',
            source: profile.source,
            target: profile.target,
            mode: 'full',
            profile: profile.name,
            counts: {
              includes: current.plan.includes.length,
              exported: n,
              imported: n,
              alreadyInTarget: 9,
              skippedItems: 0,
            },
            issues: [
              {
                type: 'notice',
                severity: 'info',
                path: '',
                detail: `9 template(s), rendering(s) and folder(s) already exist in the target with the same ID, so they were not copied.`,
                fix: 'Nothing to do.',
              },
            ],
          };
          emit({ type: 'report', report });
          return okr({ pulled: n, copied: n, copy: true, report });
        }
        step('prepare', 'running');
        await cw(200);
        step('prepare', 'done', 'DevSync data folder');
        step('pull', 'running', profile.source);
        emit({ type: 'log', level: 'cmd', message: `> dotnet sitecore ser pull -n ${profile.source}` });
        for (const i of current.plan.includes) {
          await cw(90);
          emit({ type: 'log', level: 'info', message: `[master] Serialized ${i.path}` });
        }
        const files = current.plan.includes.reduce((a, i) => a + (i.scope === 'SingleItem' ? 1 : 6), 0);
        step('pull', 'done', `${files} item files`);
        if (profile.mask.enabled) {
          step('mask', 'running');
          await cw(300);
          step('mask', 'done', '4 values masked in 3 files');
        } else step('mask', 'skipped');
        step('check', 'running', 'comparing with your local CM');
        emit({ type: 'log', level: 'cmd', message: `> dotnet sitecore ser pull -n ${profile.target}` });
        await cw(300);
        let conflicts = [];
        if (!conflictShown && !dryRun) {
          conflictShown = true;
          conflicts = [
            {
              path: '/sitecore/content/Acme/Acme Global/Home/Data',
              kind: 'content',
              localId: '1d6b613eab204e3593ba36035851233c',
              cloudId: '4051b852676b4ac48da02acc2f807a07',
              localItems: 3,
            },
          ];
          emit({
            type: 'log',
            level: 'warn',
            message: '1 local item has the same path as a cloud item but a different ID.',
          });
          step('check', 'waiting', '1 conflict: waiting for your choice');
          const answer =
            profile.onConflict !== 'ask' && profile.onConflict
              ? { decision: profile.onConflict }
              : await new Promise((r) => {
                  conflictResolve = r;
                  conflictListener(conflicts);
                });
          if (answer.decision === 'cancel') throw CANCEL;
          emit({
            type: 'log',
            level: 'info',
            message:
              answer.decision === 'replace'
                ? 'Moved local …/Home/Data to the local Recycle Bin.'
                : 'Skipped 1 conflicting path. Your local version was kept.',
          });
          step('check', 'done', `1 conflict: ${answer.decision === 'replace' ? 'replaced local' : 'kept local'}`);
          current.decision = answer.decision;
        } else step('check', 'done', 'no conflicts');
        if (dryRun) step('push', 'skipped', 'dry run: nothing changed locally');
        else {
          step('push', 'running', profile.target);
          emit({ type: 'log', level: 'cmd', message: `> dotnet sitecore ser push -n ${profile.target}` });
          for (const i of current.plan.includes) {
            await cw(70);
            emit({
              type: 'log',
              level: 'info',
              message: `[master] ${i.allowedPushOperations === 'CreateOnly' ? 'Exists' : 'Updated'} ${i.path}`,
            });
          }
          step('push', 'done');
          lastSync[profile.name] = new Date().toISOString();
        }
        const issues = [];
        if (current.decision === 'replace')
          issues.push({
            type: 'conflict-replaced',
            severity: 'info',
            path: '/sitecore/content/Acme/Acme Global/Home/Data',
            id: '1d6b613eab204e3593ba36035851233c',
            detail: 'Replaced the local item (different ID) with the cloud one.',
            fix: 'Undo: restore it from the local Recycle Bin.',
            more: 'local ID 4051b8523e4d4f2fb6e6d6752dbd0001',
          });
        if (current.decision === 'skip')
          issues.push({
            type: 'conflict-kept',
            severity: 'warning',
            path: '/sitecore/content/Acme/Acme Global/Home/Data',
            id: '1d6b613eab204e3593ba36035851233c',
            detail: 'Kept the local item (different ID); the cloud version was not pushed.',
            fix: 'Sync again and choose Replace to get it.',
            more: 'local ID 4051b8523e4d4f2fb6e6d6752dbd0001',
          });
        if (!dryRun)
          issues.push({
            type: 'orphan',
            severity: 'warning',
            path: '/sitecore/content/Acme/Acme Global/Home/Products/Data/Quick Links',
            id: '2370c00c3e4d4f2fb6e6d6752dbdaf7e',
            templateId: 'af8c3de5068c4bc4b17890e29168da29',
            items: 2,
            detail: "Its template is missing in the cloud, so it can't be pushed (with 1 below).",
            fix: 'Change its template or delete it in the cloud.',
          });
        const report = {
          at: new Date().toISOString(),
          status: 'completed',
          source: profile.source,
          target: profile.target,
          dryRun,
          mode: 'full',
          profile: profile.name,
          counts: {
            pulledFiles: files,
            includes: current.plan.includes.length,
            alreadyLocal: 9,
            skippedItems: issues.filter((i) => i.severity === 'warning').reduce((a, i) => a + (i.items || 1), 0),
            conflicts: current.decision ? 1 : 0,
          },
          issues,
        };
        emit({ type: 'report', report });
        emit({ type: 'done', pulled: files });
        return okr({
          pulled: files,
          conflicts: current.decision ? [{ path: '/sitecore/content/Acme/Acme Global/Home/Data' }] : [],
          decision: current.decision,
          warnings: [],
          report,
        });
      }, arg),
    saveReport: () => okr(null),
    removeLegacy: () => okr(true),
    cancel: () => {
      cancelled = true;
      if (conflictResolve) conflictResolve({ decision: 'cancel' });
      return okr(true);
    },
    onConflicts: (fn) => {
      conflictListener = fn;
    },
    resolveConflicts: (a) => {
      if (conflictResolve) {
        conflictResolve(a);
        conflictResolve = null;
      }
      return okr(true);
    },
    openWorkspace: () => okr(true),
    onEvent: (fn) => {
      listener = fn;
    },
  };

  window.__DEVSYNC_DEMO__ = true;
})();
