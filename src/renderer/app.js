'use strict';
const nOf = (n, w, pl) => `${n} ${n === 1 ? w : pl || w + 's'}`;

const $ = (id) => document.getElementById(id);
const api = window.devsync;

const state = {
  project: null,
  settings: {},
  connected: false,
  authMode: 'cli',
  selections: new Map(), // id -> { id, path, name, scope }
  planned: null,
  plannedKey: null,
  busy: false,
  local: null, // local CM check: null (not checked) | 'checking' | [] (ready) | [problems]
};

// Resolves when startup (reopen project, auto-connect) is done; host commands wait for it.
let markStarted;
const started = new Promise((r) => {
  markStarted = r;
});

const SCOPES = [
  ['ItemAndDescendants', 'With everything below'],
  ['ItemAndChildren', 'With children'],
  ['SingleItem', 'This item only'],
];

// ---------- helpers ----------
async function call(fn, arg) {
  const r = await fn(arg);
  if (!r.ok) {
    const e = new Error(r.error);
    e.cancelled = !!r.cancelled;
    e.report = r.report || null;
    e.code = r.code || null;
    throw e;
  }
  return r.data;
}
function el(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v === true) e.setAttribute(k, '');
    else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null && k !== '') e.append(k.nodeType ? k : document.createTextNode(String(k)));
  return e;
}
let toastTimer;
function toast(msg, kind = '') {
  const t = $('toast');
  t.textContent = msg;
  t.className = `toast ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 5000);
}
/** The first sentence of a long engine message, for places that need one line. */
function firstSentence(m, max = 150) {
  const t = String(m || '')
    .replace(/\s+/g, ' ')
    .trim();
  const cut = t.search(/[.!?](\s|$)/);
  const one = cut > 0 ? t.slice(0, cut + 1) : t;
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}
const fmtTime = (iso) => {
  try {
    return new Date(iso).toLocaleTimeString();
  } catch {
    return '';
  }
};
const fmtDate = (iso) => {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
};
const short = (h) =>
  String(h)
    .replace(/^https?:\/\//, '')
    .replace(/\/$/, '');
const folderName = (p) => String(p).split(/[\\/]/).filter(Boolean).pop() || p;
const saveSettings = (patch) => {
  state.settings = { ...state.settings, ...patch };
  api.setSettings(patch).catch(() => {});
};

// ---------- project ----------
async function pickProject() {
  try {
    const info = await call(api.pickProject);
    if (info) {
      applyProject(info);
      openConnectionIfNeeded();
    }
  } catch (e) {
    toast(e.message, 'err');
  }
}

function applyProject(info) {
  state.project = info;
  state.connected = false;
  state.connectError = null;
  state.local = null;
  $('welcome').classList.add('hidden');
  $('projectName').textContent = folderName(info.root);
  $('projectPill').title = `${info.root}\nClick to change project`;

  const cloud = info.endpoints.filter((e) => e.kind === 'cloud');
  const local = info.endpoints.filter((e) => e.kind === 'local');
  fillSelect(
    $('source'),
    cloud.map((e) => [e.name, `${e.name}  ·  ${short(e.host)}`]),
    'No cloud environment yet',
  );
  fillTargets(local, cloud);
  if (state.settings.lastSource && cloud.some((e) => e.name === state.settings.lastSource))
    $('source').value = state.settings.lastSource;
  if (state.settings.lastTarget && [...local, ...cloud].some((e) => e.name === state.settings.lastTarget))
    $('target').value = state.settings.lastTarget;
  $('noCloud').classList.toggle('hidden', cloud.length > 0);
  $('addEnv').classList.toggle('hidden', cloud.length > 0);
  $('connectBtn').disabled = cloud.length === 0;

  if (info.loginCommand) $('loginCmd').textContent = info.loginCommand;
  renderProfiles();
  renderConn();
  renderMode();
  renderReport(info.lastReport || null);
  offerLegacyCleanup(info);
  $('tree').replaceChildren(el('div', { class: 'empty' }, 'Connect to browse your content.'));
  $('sites').replaceChildren();
  updateActions();
}

// "To": local CMs first; other cloud environments under "Copy to cloud environment".
function fillTargets(local, cloud) {
  const sel = $('target');
  const opts = local.map((e) => el('option', { value: e.name }, `${e.name}  ·  ${short(e.host)}`));
  if (!local.length) opts.push(el('option', { value: '' }, 'No local CM endpoint'));
  if (cloud.length) {
    opts.push(
      el(
        'optgroup',
        { label: 'Copy to cloud environment' },
        ...cloud.map((e) =>
          el(
            'option',
            { value: e.name, 'data-cloud': '1', 'data-prod': e.looksProd ? '1' : false },
            `${e.name}  ·  ${short(e.host)}`,
          ),
        ),
      ),
    );
  }
  sel.replaceChildren(...opts);
}
const targetOption = () => $('target').selectedOptions[0] || null;
const isCopy = () => !!(targetOption() && targetOption().dataset.cloud);

/** Switch the middle pane between "Sync to local" and "Copy to <environment>". */
function renderMode() {
  const copy = isCopy();
  const tgt = $('target').value;
  $('syncTitle').textContent = copy ? 'Copy to environment' : 'Sync to local';
  $('syncBtn').textContent = copy ? `Copy to ${tgt}` : 'Sync to local';
  $('syncBtn').title = copy
    ? `Copies the selected items and everything they need into ${tgt} with Sitecore's Content Transfer API. Items with the same ID are updated; nothing in ${tgt} is deleted.`
    : 'Brings everything the selected items need: templates, renderings, datasources, media and parent folders. Nothing on your machine is deleted without asking.';
  $('maskSwitch').classList.toggle('hidden', copy);
  $('dryRunBtn').classList.toggle('hidden', copy);
  $('dryRunSep').classList.toggle('hidden', copy);
  $('copyNote').classList.toggle('hidden', !copy);
  $('targetAuth').classList.toggle('hidden', !copy);
  const labels = copy
    ? { pull: 'Export', check: 'Upload', push: 'Import' }
    : { pull: 'Pull', check: 'Check', push: 'Push' };
  for (const [id, text] of Object.entries(labels)) {
    const li = $('steps').querySelector(`[data-step=${id}]`);
    if (li && li.firstChild) li.firstChild.textContent = text;
  }
  const mask = $('steps').querySelector('[data-step=mask]');
  if (mask) mask.classList.toggle('hidden', copy);
  if (copy) loadTargetCreds();
  updateActions();
}

async function loadTargetCreds() {
  if (!state.project || !$('target').value) return;
  try {
    const c = await call(api.getCreds, { endpoint: $('target').value });
    $('tgtClientId').value = c ? c.clientId : '';
    $('tgtClientSecret').value = c ? c.clientSecret : '';
  } catch {
    /* nothing remembered */
  }
}

function fillSelect(sel, options, emptyText) {
  sel.replaceChildren(
    ...(options.length
      ? options.map(([v, t]) => el('option', { value: v }, t))
      : [el('option', { value: '' }, emptyText)]),
  );
}

function renderConn(status) {
  const dot = $('connDot');
  const src = $('source').value,
    tgt = $('target').value;
  const localDown = state.connected && !isCopy() && Array.isArray(state.local) && state.local.length > 0;
  dot.className = `dot ${status === 'busy' ? 'busy' : status === 'err' ? 'err' : localDown ? 'warn' : state.connected ? 'ok' : ''}`;
  $('connText').textContent = src && tgt ? `${src} → ${tgt}${isCopy() ? ' (cloud)' : ''}` : 'Set up connection';
  $('connPill').title = localDown
    ? `${state.local[0].title || state.local[0].message} · connection settings`
    : 'Connection settings';
}

function openConnectionIfNeeded() {
  if (!state.connected) $('connDialog').showModal();
}

// ---------- connection ----------
function setAuthMode(mode, persist = true) {
  state.authMode = mode;
  for (const b of $('authMode').querySelectorAll('button')) b.classList.toggle('on', b.dataset.mode === mode);
  $('authCli').classList.toggle('hidden', mode !== 'cli');
  $('authAutomation').classList.toggle('hidden', mode !== 'automation');
  if (persist) saveSettings({ authMode: mode });
  if (mode === 'automation') loadRememberedCreds();
}

async function loadRememberedCreds() {
  if (!state.project || !$('source').value) return null;
  try {
    const c = await call(api.getCreds, { endpoint: $('source').value });
    if (c) {
      $('clientId').value = c.clientId;
      $('clientSecret').value = c.clientSecret;
    }
    return c;
  } catch {
    return null;
  }
}

async function connect({ silent = false } = {}) {
  if (!state.project) return;
  const source = $('source').value;
  if (!source) {
    if (!silent) setStatus('Add a cloud environment first.', 'err');
    return;
  }
  const auth =
    state.authMode === 'automation'
      ? { mode: 'automation', clientId: $('clientId').value.trim(), clientSecret: $('clientSecret').value.trim() }
      : { mode: 'cli' };
  setStatus('Connecting…');
  renderConn('busy');
  $('connectBtn').disabled = true;
  state.connecting = true;
  updateActions();
  try {
    const r = await call(api.connect, { source, auth, remember: $('remember').checked });
    state.connected = true;
    saveSettings({ lastSource: source, lastTarget: $('target').value });
    renderNoSites(r.diagnosis || null);
    if (r.diagnosis) {
      // Connected but nothing visible: keep the dialog open with the reason and the fix.
      setStatus('Connected · no sites', 'warn');
      renderConn();
      if (!$('connDialog').open) $('connDialog').showModal();
    } else {
      setStatus(`Connected · ${r.sites.length} site${r.sites.length === 1 ? '' : 's'}`, 'ok');
      renderConn();
      if ($('connDialog').open) $('connDialog').close();
    }
    renderSites(r.sites);
    state.connectError = null;
    checkLocal(); // don't wait: a stopped Docker shows up at the top of the Sync card within seconds
    await loadTreeRoot(r.sites.length === 1 ? r.sites[0].rootPath : '/sitecore/content');
  } catch (e) {
    state.connected = false;
    state.connectError = e.message;
    renderNoSites(null);
    setStatus(firstSentence(e.message, 90), 'err');
    $('connStatus').title = e.message;
    renderConn('err');
    if (isExpired(e.message)) {
      // No extra "Log in" click: start the login now (the banner shows the code). After an
      // automatic reconnect, just show the banner, so a failing login never loops.
      if (!silent && !state.login) startLogin();
    } else if (silent) {
      $('connDialog').showModal();
    }
  } finally {
    $('connectBtn').disabled = false;
    state.connecting = false;
    updateActions();
  }
}
// ---------- readiness: can the user sync right now, and if not, why? ----------
// One place decides whether Sync / Preview / Dry run are enabled, and says why not: at the top
// of the Sync card (problems the user must fix outside DevSync) and under the Sync button.
let localTimer = null;
async function checkLocal({ quiet = false } = {}) {
  clearTimeout(localTimer);
  if (!state.project || !state.connected || !$('target').value || isCopy()) {
    state.local = null;
    updateActions();
    return [];
  }
  if (!quiet || state.local === null) {
    state.local = 'checking';
    updateActions();
  }
  let problems = [];
  try {
    problems = (await call(api.preflight, { target: $('target').value })).problems || [];
  } catch {
    problems = [];
  }
  state.local = problems;
  renderConn();
  updateActions();
  // While something is wrong, keep checking quietly, so starting Docker clears it by itself.
  if (problems.length)
    localTimer = setTimeout(function again() {
      if (state.busy || document.hidden) localTimer = setTimeout(again, 10000);
      else checkLocal({ quiet: true });
    }, 10000);
  return problems;
}

function blocker() {
  const src = $('source').value,
    tgt = $('target').value;
  const conn = () => $('connDialog').showModal();
  if (!state.project)
    return { kind: 'project', reason: 'Open your project to start', act: ['Open project', pickProject] };
  if (state.fixing) {
    const f = state.fixing;
    if (f.state === 'failed')
      return {
        kind: 'fix',
        title: `${FIX_LABEL[f.id] || 'Fix'} didn't work`,
        fix: String(f.message).slice(0, 300),
        banner: 'err',
        act: ['Try again', () => runBannerFix(f.id)],
        act2: ['Check setup', openDoctor],
        tip: f.message,
        localOnly: true,
      };
    return {
      kind: 'fix',
      banner: 'info',
      title: FIX_PROGRESS[f.id] || 'Fixing…',
      fix: f.message || 'This can take a few minutes. The output is in the Log tab.',
      act2: ['Cancel', () => api.cancelFix()],
      localOnly: true,
    };
  }
  if (state.login) {
    const l = state.login;
    if (l.state === 'failed')
      return {
        kind: 'login',
        title: "Login didn't finish",
        fix: firstSentence(l.message.replace(/^Login didn't finish:?\s*/i, '')) || 'Try again.',
        banner: 'err',
        cmd: (state.project && state.project.loginCommand) || '',
        act: ['Try again', () => startLogin({ switchOrg: l.switchOrg })],
        tip: l.message,
      };
    return {
      kind: 'login',
      banner: 'info',
      title: l.code ? 'Confirm this code in your browser' : 'Starting Sitecore login…',
      fix: l.code
        ? l.switchOrg
          ? 'Then pick the organization. DevSync reconnects by itself.'
          : 'DevSync reconnects by itself.'
        : 'The sign-in page opens in your browser.',
      cmd: l.code || '',
      act: l.url ? ['Open sign-in page', () => api.openLoginPage({ url: l.url })] : null,
      act2: ['Cancel', () => api.cancelLogin()],
    };
  }
  if (state.connecting) return { kind: 'connecting', reason: `Connecting to ${src}…` };
  if (!src)
    return {
      kind: 'source',
      title: 'No cloud environment yet',
      fix: 'Add the environment to sync from.',
      banner: 'info',
      act: ['Add environment', conn],
    };
  if (!state.connected) {
    const err = state.connectError;
    if (!err) return { kind: 'connect', reason: `Not connected to ${src}`, act: ['Connect', () => connect()] };
    return isExpired(err)
      ? {
          kind: 'connect',
          title: 'Your Sitecore login expired',
          fix: 'Log in again to continue.',
          banner: 'err',
          act: ['Log in', () => startLogin()],
          tip: err,
        }
      : {
          kind: 'connect',
          title: `Can't connect to ${src}`,
          fix: firstSentence(err),
          banner: 'err',
          act: ['Try again', () => connect()],
          act2: ['Settings', conn],
          tip: err,
        };
  }
  if (!tgt)
    return {
      kind: 'target',
      title: 'No local CM endpoint',
      fix: 'Connect your local CM in the project folder.',
      cmd: 'dotnet sitecore connect --ref xmcloud --cm https://xmcloudcm.localhost --allow-write true -n local',
      banner: 'err',
      act: [FIX_LABEL['local-connect'], () => runBannerFix('local-connect')],
      act2: ['Check again', () => refreshAfterLogin(true)],
    };
  if (isCopy() && tgt === src)
    return {
      kind: 'same',
      title: 'Source and target are the same',
      fix: 'Pick another target environment.',
      banner: 'warn',
      act: ['Change target', conn],
    };
  if (!isCopy() && state.local === 'checking')
    return { kind: 'checking', reason: 'Checking your local CM…', localOnly: true };
  if (!isCopy() && Array.isArray(state.local) && state.local.length) {
    const p = state.local[0];
    const fixId = PREFLIGHT_FIX[p.id];
    return {
      kind: 'local',
      title: p.title || firstSentence(p.message),
      fix: p.fix || '',
      cmd: p.cmd,
      tip: p.detail,
      banner: 'err',
      localOnly: true,
      act: fixId ? [FIX_LABEL[fixId], () => runBannerFix(fixId)] : ['Check again', () => checkLocal()],
      act2: fixId ? ['Check again', () => checkLocal()] : ['Check setup', openDoctor],
    };
  }
  if (!state.selections.size) return { kind: 'select', quiet: true }; // the empty selection list says it
  return null;
}

function updateActions() {
  if (state.busy) return; // setBusy owns the buttons while a run is going
  const b = blocker();
  // Dry run only pulls: it doesn't need the local CM, so a local problem doesn't block it.
  const dryOk = !b || (b.localOnly && state.selections.size > 0);
  $('syncBtn').disabled = !!b;
  $('previewBtn').disabled = !!b;
  $('dryRunBtn').disabled = !dryOk;
  $('dryRunBtn').title =
    b && b.localOnly && dryOk
      ? 'Pulls from the cloud only. Works without the local CM.'
      : 'Pulls from the cloud only. Nothing changes locally.';
  // One place for the reason: the banner for problems to fix, else a short line under the button.
  const reason = $('syncReason');
  reason.classList.toggle('hidden', !b || !!b.banner || !!b.quiet);
  if (b && !b.banner)
    reason.replaceChildren(
      b.reason,
      b.act ? el('span', {}, ' · ', el('button', { type: 'button', class: 'link', onclick: b.act[1] }, b.act[0])) : '',
    );
  const banner = $('readyBanner');
  banner.classList.toggle('hidden', !(b && b.banner));
  if (b && b.banner) {
    banner.className = `ready-banner ${b.banner === 'err' ? '' : b.banner}`;
    banner.title = b.tip || '';
    $('readyTitle').textContent = b.title;
    $('readyFix').textContent = b.fix || '';
    $('readyCmd').classList.toggle('hidden', !b.cmd);
    $('readyCmdText').textContent = b.cmd || '';
    $('readyCmdText').title = b.cmd || '';
    $('readyActions').replaceChildren(
      b.act
        ? el(
            'button',
            {
              type: 'button',
              class: 'btn small',
              title: b.kind === 'local' ? 'DevSync also checks every 10 seconds' : '',
              onclick: b.act[1],
            },
            b.act[0],
          )
        : '',
      b.act2 ? el('button', { type: 'button', class: 'btn ghost small', onclick: b.act2[1] }, b.act2[0]) : '',
    );
  }
}

const isExpired = (m) =>
  /login has expired|log in again|not logged in|refresh token|not ?authenticated/i.test(String(m || ''));

// Sitecore CLI login, run by DevSync in the project folder. The code and sign-in link show at
// the top of the Sync card; when it's done DevSync reloads the environments and reconnects.
async function startLogin({ switchOrg = false } = {}) {
  if (!state.project) return;
  state.login = { state: 'starting', switchOrg };
  if ($('connDialog').open) $('connDialog').close();
  updateActions();
  try {
    await call(api.startLogin, { switchOrg });
  } catch (e) {
    state.login = { state: 'failed', message: e.message, switchOrg };
    updateActions();
  }
}
async function onLoginEvent(e) {
  const switchOrg = state.login ? state.login.switchOrg : false;
  if (e.state === 'starting' || e.state === 'waiting') {
    state.login = { ...e, switchOrg };
    updateActions();
    return;
  }
  if (e.state === 'cancelled') {
    state.login = null;
    updateActions();
    return;
  }
  if (e.state === 'failed') {
    state.login = { state: 'failed', message: e.message || "Login didn't finish.", switchOrg };
    updateActions();
    return;
  }
  if (e.state === 'done') {
    state.login = null;
    state.connectError = null;
    $('reloginNote').textContent = '';
    toast('Logged in. Reconnecting…', 'ok');
    updateActions();
    lastRefresh = 0;
    await refreshAfterLogin(true);
  }
}

/** In-app confirmation (window.confirm is blocked inside VS Code webviews). */
function askConfirm({ title, text, ok = 'OK', danger = false }) {
  return new Promise((resolve) => {
    const d = $('askDialog');
    $('askTitle').textContent = title;
    $('askText').textContent = text;
    $('askOk').textContent = ok;
    $('askOk').className = `btn ${danger ? 'danger' : 'primary'}`;
    d.returnValue = '';
    d.addEventListener('close', () => resolve(d.returnValue === 'ok'), { once: true });
    d.showModal();
  });
}

// ---------- after a CLI login (user.json changed): reload environments, reconnect ----------
let lastRefresh = 0;
async function refreshAfterLogin(force = false) {
  if (!state.project || state.busy || Date.now() - lastRefresh < 3000) return;
  lastRefresh = Date.now();
  let info;
  try {
    info = await call(api.reloadProject);
  } catch {
    return;
  }
  const names = (p) =>
    (p.endpoints || [])
      .map((e) => `${e.name}|${e.host}`)
      .sort()
      .join(',');
  const restored = info.restoredEndpoints || [];
  const loginChanged = (info.loginId || null) !== (state.project.loginId || null);
  const changed = loginChanged || names(info) !== names(state.project) || restored.length;
  if (restored.length)
    toast(
      `The Sitecore login removed ${restored.join(', ')} from user.json. DevSync put ${restored.length === 1 ? 'it' : 'them'} back.`,
      'ok',
    );
  const empty = !$('noSites').classList.contains('hidden');
  if (!changed && !force && !empty && state.connected) {
    state.project = { ...state.project, ...info, lastReport: state.project.lastReport };
    return;
  }
  const wasConnected = state.connected;
  applyProject(info);
  if ($('source').value && (wasConnected || force || loginChanged || empty)) await connect({ silent: true });
}

function renderNoSites(d) {
  $('noSites').classList.toggle('hidden', !d);
  if (!d) return;
  $('noSitesMsg').textContent = d.title || firstSentence(d.message);
  $('noSitesFix').textContent = d.detail || '';
  $('noSites').title = d.fix || '';
  $('reloginBtn').classList.toggle('hidden', d.canSwitch === false || !d.fix);
  $('reloginNote').textContent = '';
}
function startRelogin() {
  return startLogin({ switchOrg: true });
}
function setStatus(t, k = '') {
  const s = $('connStatus');
  s.textContent = t;
  s.className = `status ${k}`;
}

// add cloud environment
async function loadCloudProjects() {
  const btn = $('loadProjects');
  btn.disabled = true;
  btn.textContent = 'Loading…';
  try {
    const res = await call(api.cloudProjects);
    const projects = Array.isArray(res) ? res : res.projects;
    const org = !Array.isArray(res) && res.org && (res.org.name || res.org.id);
    const line = $('orgLine');
    line.className = 'org-line';
    line.replaceChildren(
      org
        ? el('span', {}, 'Projects in ', el('b', {}, org), ', the organization your CLI login is for.')
        : el('span', {}, 'Projects in the organization your CLI login is for.'),
    );
    const sel = $('cloudProject');
    sel.replaceChildren(
      ...(projects.length
        ? projects.map((p) => el('option', { value: p.id }, p.name))
        : [el('option', { value: '' }, 'No projects found')]),
    );
    sel.disabled = !projects.length;
    if (projects.length) await loadCloudEnvironments();
  } catch (e) {
    setStatus(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Load my projects';
  }
}
async function loadCloudEnvironments() {
  const projectId = $('cloudProject').value;
  const box = $('envList');
  if (!projectId) return;
  box.replaceChildren(el('div', { class: 'hint' }, 'Loading environments…'));
  try {
    const res = await call(api.cloudEnvironments, { projectId });
    const envs = Array.isArray(res) ? res : res.environments;
    if (!Array.isArray(res) && res.sourceInOtherOrg) {
      const line = $('orgLine');
      line.className = 'org-line warn';
      line.append(
        ' ',
        el(
          'span',
          {},
          `"${res.sourceInOtherOrg}" is not in this organization: `,
          el('button', { type: 'button', class: 'link', onclick: startRelogin }, 'log in to its organization'),
          '.',
        ),
      );
    }
    const hosts = new Set((state.project?.endpoints || []).map((e) => short(e.host).toLowerCase()));
    box.replaceChildren(
      ...(envs.length
        ? envs.map((e) => {
            const already = e.host && hosts.has(short(e.host).toLowerCase());
            return el(
              'div',
              { class: 'env-row' },
              el(
                'div',
                {},
                el('b', {}, e.name),
                e.isProd ? el('span', { class: 'prod' }, 'PROD') : '',
                el('div', { class: 'host' }, e.host || e.id),
              ),
              el(
                'button',
                { type: 'button', class: 'btn small', disabled: already, onclick: () => addEnvironment(e.id) },
                already ? 'Added' : 'Add',
              ),
            );
          })
        : [el('div', { class: 'hint' }, 'No environments in this project.')]),
    );
  } catch (e) {
    box.replaceChildren(el('div', { class: 'hint' }, e.message));
  }
}
async function addEnvironment(environmentId) {
  if (!environmentId) return setStatus('Enter an environment ID.', 'err');
  setStatus('Adding environment with the Sitecore CLI…');
  try {
    const before = new Set((state.project?.endpoints || []).map((e) => e.name));
    const info = await call(api.connectEnvironment, { environmentId });
    applyProject(info);
    const added = info.endpoints.find((e) => e.kind === 'cloud' && !before.has(e.name));
    if (added) $('source').value = added.name;
    setStatus(added ? `Added "${added.name}". Click Connect.` : 'Environment added.', 'ok');
  } catch (e) {
    setStatus(e.message, 'err');
  }
}

// ---------- tree ----------
// A few sites: one-click chips. Many sites (multi-region solutions): one search box with a list,
// so the content tree keeps its height and any site is a couple of keystrokes away.
const MAX_SITE_CHIPS = 5;
const ALL_CONTENT = '/sitecore/content';
function renderSites(sites) {
  const box = $('sites');
  state.siteList = sites;
  if (sites.length <= MAX_SITE_CHIPS) {
    box.replaceChildren(
      ...sites.map((s) =>
        el(
          'button',
          { class: 'chip', title: s.rootPath, 'data-root': s.rootPath, onclick: () => loadTreeRoot(s.rootPath) },
          s.name,
        ),
      ),
    );
    return;
  }
  const sorted = [...sites].sort((a, b) => a.name.localeCompare(b.name));
  const all = { name: 'All content', rootPath: ALL_CONTENT, all: true };
  const input = el('input', {
    id: 'siteSearch',
    class: 'site-search',
    type: 'text',
    autocomplete: 'off',
    spellcheck: 'false',
    placeholder: `Search ${sites.length} sites…`,
    'aria-label': 'Site',
    role: 'combobox',
    'aria-expanded': 'false',
    'aria-controls': 'siteList',
  });
  const list = el('div', { id: 'siteList', class: 'site-list', role: 'listbox', hidden: true });
  let shown = [];
  let active = 0;
  const short = (p) => p.replace(/^\/sitecore\/content\//i, '');
  const paint = () => {
    const q = input.value.trim().toLowerCase();
    const cur = (state.treeRoot || '').toLowerCase();
    shown = [all, ...sorted].filter((s) =>
      !q || s.all ? !q || 'all content'.includes(q) : (s.name + ' ' + s.rootPath).toLowerCase().includes(q),
    );
    if (active >= shown.length) active = Math.max(0, shown.length - 1);
    list.replaceChildren(
      ...(shown.length
        ? shown.map((s, i) =>
            el(
              'div',
              {
                class: 'site-opt' + (i === active ? ' active' : '') + (s.rootPath.toLowerCase() === cur ? ' on' : ''),
                role: 'option',
                onmousedown: (e) => {
                  e.preventDefault();
                  pick(s);
                },
                onmousemove: () => {
                  if (active !== i) {
                    active = i;
                    paint();
                  }
                },
              },
              el('span', { class: 'site-n' }, s.name),
              el('span', { class: 'site-p' }, s.all ? `${sites.length} sites` : short(s.rootPath)),
            ),
          )
        : [el('div', { class: 'site-empty' }, 'No site matches')]),
    );
    const a = list.querySelector('.active');
    if (a) a.scrollIntoView({ block: 'nearest' });
  };
  const open = () => {
    list.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    active = 0;
    paint();
  };
  const close = () => {
    list.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    showCurrent();
  };
  const pick = (s) => {
    input.blur();
    close();
    loadTreeRoot(s.rootPath);
  };
  function showCurrent() {
    const cur = (state.treeRoot || '').toLowerCase();
    const s = sorted.find((x) => x.rootPath.toLowerCase() === cur);
    input.value = s ? s.name : '';
    input.title = s ? s.rootPath : '';
  }
  input.addEventListener('focus', () => {
    input.select();
    open();
  });
  input.addEventListener('click', () => {
    if (list.hidden) open();
  });
  input.addEventListener('input', () => {
    active = 0;
    if (list.hidden) open();
    else paint();
  });
  input.addEventListener('blur', () => setTimeout(close, 0));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (list.hidden) open();
      else {
        active = Math.min(shown.length - 1, active + 1);
        paint();
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      active = Math.max(0, active - 1);
      paint();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (shown[active]) pick(shown[active]);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
      input.blur();
    }
  });
  box.replaceChildren(el('div', { class: 'site-picker' }, input, list));
  box._showCurrent = showCurrent;
  showCurrent();
}
function markSite(path) {
  const p = String(path || '').toLowerCase();
  state.treeRoot = path;
  for (const c of document.querySelectorAll('#sites .chip'))
    c.classList.toggle('on', String(c.dataset.root).toLowerCase() === p);
  const box = $('sites');
  if (box && box._showCurrent && document.activeElement?.id !== 'siteSearch') box._showCurrent();
}

// One box for both: a path opens it in the tree; an item ID or any other text searches the
// current site (or folder) by name. Results are real tree rows: tick to sync, expand to browse.
async function findOrGo(text) {
  if (!state.connected) return;
  if (text.startsWith('/')) return loadTreeRoot(text);
  const root = state.treeRoot || '/sitecore/content';
  const rootName = root.split('/').filter(Boolean).pop() || 'content';
  const tree = $('tree');
  state.searching = text;
  tree.replaceChildren(el('div', { class: 'empty' }, `Searching ${rootName}…`));
  try {
    const r = await call(api.searchTree, { text, root });
    if (state.searching !== text) return; // a newer search or navigation took over
    const back = el('button', { class: 'link', onclick: () => loadTreeRoot(root) }, '← Back to tree');
    const n = r.items.length;
    const head = el(
      'div',
      { class: 'search-head' },
      el(
        'span',
        {},
        n
          ? `${n}${r.more ? '+' : ''} match${n === 1 ? '' : 'es'} for “${text}” in ${rootName}`
          : `Nothing named “${text}” in ${rootName}`,
      ),
      back,
    );
    const parent = (p) => p.split('/').slice(0, -1).join('/');
    const hit = (it) => {
      const node = renderNode(it);
      node
        .querySelector('.node-row')
        .after(
          el(
            'button',
            { class: 'hit-path link', title: 'Show in the tree', onclick: () => loadTreeRoot(parent(it.path)) },
            parent(it.path).replace(/^\/sitecore\/content\//i, ''),
          ),
        );
      return el('div', { class: 'search-hit' }, node);
    };
    tree.replaceChildren(
      head,
      ...r.items.map(hit),
      r.more ? el('div', { class: 'hint back' }, 'Showing the first 50. Type more of the name to narrow it down.') : '',
    );
  } catch (e) {
    tree.replaceChildren(
      el('div', { class: 'empty' }, `Search failed: ${firstSentence(e.message)} Type a path (/sitecore/…) instead.`),
    );
  }
}

async function loadTreeRoot(path) {
  if (!state.connected) return;
  state.searching = null;
  markSite(path);
  const tree = $('tree');
  tree.replaceChildren(el('div', { class: 'empty' }, 'Loading…'));
  try {
    const item = await call(api.children, { path, language: 'en' });
    if (!item) {
      tree.replaceChildren(el('div', { class: 'empty' }, `Not found: ${path}`));
      return;
    }
    const parts = item.path.split('/');
    const up = parts.length > 2 ? parts.slice(0, -1).join('/') : null;
    tree.replaceChildren(
      up
        ? el('div', { class: 'back' }, el('button', { class: 'link', onclick: () => loadTreeRoot(up) }, `↑ ${up}`))
        : '',
      renderNode(item, true),
    );
    $('pathInput').value = item.path;
  } catch (e) {
    tree.replaceChildren(el('div', { class: 'empty' }, e.message));
  }
}

function renderNode(item, expanded = false) {
  const box = el('div', { class: 'node-children' });
  const twisty = el('span', { class: `twisty ${item.hasChildren === false ? 'leaf' : ''}` }, expanded ? '▾' : '▸');
  const cb = el('input', { type: 'checkbox', title: 'Sync this item' });
  cb.checked = state.selections.has(item.id);
  const name = el('span', { class: 'node-name', title: item.path }, item.name);
  const node = el(
    'div',
    { class: `node ${cb.checked ? 'selected' : ''}`, 'data-id': item.id },
    el('div', { class: 'node-row' }, twisty, cb, name, el('span', { class: 'node-tpl' }, item.template || '')),
    box,
  );

  let loaded = false;
  const fill = (list) => {
    loaded = true;
    box.replaceChildren(
      ...(list.length ? list.map((c) => renderNode(c)) : [el('div', { class: 'hint back' }, 'No children')]),
    );
  };
  if (expanded && item.children) fill(item.children);
  else box.classList.add('hidden');

  const toggle = async () => {
    if (item.hasChildren === false) return;
    const open = box.classList.contains('hidden');
    twisty.textContent = open ? '▾' : '▸';
    box.classList.toggle('hidden', !open);
    if (open && !loaded) {
      box.replaceChildren(el('div', { class: 'hint back' }, 'Loading…'));
      try {
        fill((await call(api.children, { id: item.id, language: 'en' })).children || []);
      } catch (e) {
        box.replaceChildren(el('div', { class: 'hint back' }, e.message));
      }
    }
  };
  twisty.addEventListener('click', toggle);
  name.addEventListener('click', toggle);
  cb.addEventListener('change', () => {
    if (state.busy) {
      cb.checked = state.selections.has(item.id);
      return;
    } // locked while running
    if (cb.checked)
      state.selections.set(item.id, { id: item.id, path: item.path, name: item.name, scope: 'ItemAndDescendants' });
    else state.selections.delete(item.id);
    node.classList.toggle('selected', cb.checked);
    renderSelection();
  });
  return node;
}

function syncTreeChecks() {
  for (const n of document.querySelectorAll('.node')) {
    const on = state.selections.has(n.dataset.id);
    n.classList.toggle('selected', on);
    const cb = n.querySelector(':scope > .node-row input[type=checkbox]');
    if (cb) cb.checked = on;
  }
}

// ---------- selection ----------
function renderSelection() {
  const box = $('selection');
  $('selCount').textContent = `${state.selections.size} selected`;
  updateActions();
  if (!state.selections.size) {
    box.replaceChildren(el('div', { class: 'empty small' }, 'Nothing selected yet. Tick items in the tree.'));
    return;
  }
  box.replaceChildren(
    ...[...state.selections.values()].map((s) => {
      const sel = el(
        'select',
        {
          onchange: (e) => {
            if (state.busy) {
              e.target.value = s.scope;
              return;
            }
            s.scope = e.target.value;
          },
        },
        ...SCOPES.map(([v, t]) => {
          const o = el('option', { value: v }, t);
          if (v === s.scope) o.selected = true;
          return o;
        }),
      );
      return el(
        'div',
        { class: 'sel-item' },
        el('div', { class: 'sel-name', title: s.path }, s.name, el('small', {}, s.path)),
        sel,
        el(
          'button',
          {
            class: 'icon-btn',
            title: 'Remove from the sync',
            'aria-label': `Remove ${s.name}`,
            onclick: () => {
              if (state.busy) return;
              state.selections.delete(s.id);
              renderSelection();
              syncTreeChecks();
            },
          },
          '✕',
        ),
      );
    }),
  );
}

// ---------- profile <-> form ----------
// Everything else is automatic: all dependencies, parent folders, safe push, ask on conflicts.
function currentProfile() {
  return {
    name: $('profileSelect').value || 'Quick sync',
    source: $('source').value,
    target: $('target').value,
    language: 'en',
    selections: [...state.selections.values()],
    dependencies: { media: $('includeMedia').checked }, // media only when switched on
    pushMode: 'safe',
    includeAncestors: true,
    onConflict: 'ask',
    mask: { enabled: !isCopy() && $('maskOn').checked },
  };
}

function applyProfile(p) {
  if (p.source && [...$('source').options].some((o) => o.value === p.source)) $('source').value = p.source;
  if (p.target && [...$('target').options].some((o) => o.value === p.target)) $('target').value = p.target;
  state.selections = new Map((p.selections || []).map((s) => [s.id, { ...s }]));
  $('maskOn').checked = !!(p.mask && p.mask.enabled);
  $('includeMedia').checked = !!(p.dependencies && p.dependencies.media === true); // off unless switched on
  renderLastSync(p);
  renderSelection();
  syncTreeChecks();
  renderConn();
  renderMode();
}

function renderLastSync(p) {
  const has = !!(p && p.lastSyncAt);
  $('optDelta').disabled = !has;
  if (!has) $('optDelta').checked = false;
  $('lastSyncText').textContent = has
    ? `last ${fmtDate(p.lastSyncAt)}`
    : p && p.name
      ? 'after the first sync'
      : 'save a profile first';
}

function renderProfiles() {
  const sel = $('profileSelect');
  const cur = sel.value || state.settings.lastProfile || '';
  const all = state.project?.profiles || [];
  sel.replaceChildren(
    el('option', { value: '' }, 'Unsaved selection'),
    ...all.map((p) => el('option', { value: p.name }, p.name)),
  );
  if (cur && all.some((p) => p.name === cur)) sel.value = cur;
  $('deleteProfile').classList.toggle('hidden', !sel.value);
}

async function saveProfile() {
  if (!state.selections.size) return toast('Tick some content first.', 'err');
  const name = await askName($('profileSelect').value || '');
  if (!name) return;
  const p = { ...currentProfile(), name };
  try {
    state.project = await call(api.saveProfile, { profile: p });
    renderProfiles();
    $('profileSelect').value = p.name;
    $('deleteProfile').classList.remove('hidden');
    saveSettings({ lastProfile: p.name });
    renderLastSync(state.project.profiles.find((x) => x.name === p.name));
    toast(`Saved "${p.name}".`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
}

function askName(initial) {
  return new Promise((resolve) => {
    const d = $('nameDialog');
    $('profileNameInput').value = initial;
    d.returnValue = '';
    d.addEventListener('close', () => resolve(d.returnValue === 'save' ? $('profileNameInput').value.trim() : ''), {
      once: true,
    });
    d.showModal();
    $('profileNameInput').select();
  });
}

async function deleteProfile() {
  const name = $('profileSelect').value;
  if (!name) return;
  if (
    !(await askConfirm({
      title: `Delete "${name}"?`,
      text: 'The saved selection and its options are removed. Nothing in Sitecore changes.',
      ok: 'Delete profile',
      danger: true,
    }))
  )
    return;
  try {
    state.project = await call(api.deleteProfile, { name });
    $('profileSelect').value = '';
    saveSettings({ lastProfile: '' });
    renderProfiles();
    renderLastSync(null);
    toast(`Deleted "${name}".`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
}

// ---------- plan + run ----------
function checkReady() {
  if (!state.project) {
    pickProject();
    return false;
  }
  if (!state.connected) {
    $('connDialog').showModal();
    return false;
  }
  if (!state.selections.size) {
    updateActions();
    return false;
  }
  if (!$('target').value) {
    toast('No local CM endpoint. Run "dotnet sitecore connect … -n local".', 'err');
    $('connDialog').showModal();
    return false;
  }
  if (isCopy() && $('target').value === $('source').value) {
    toast('The source and target are the same environment.', 'err');
    $('connDialog').showModal();
    return false;
  }
  return true;
}

async function makePlan({ dryRun = false } = {}) {
  const profile = currentProfile();
  const mode = $('optDelta').checked ? 'delta' : 'full';
  const key = JSON.stringify({ profile, mode });
  if (state.planned && state.plannedKey === key) return { profile, planned: state.planned };
  step('plan', 'running', 'finding dependencies…');
  const planned = await call(api.plan, { profile, mode, skipLocalCheck: dryRun });
  state.planned = planned;
  state.plannedKey = key;
  renderPlan(planned);
  step('plan', 'done', nOf(planned.plan.includes.length, 'include'));
  return { profile, planned };
}

async function preview() {
  if (!checkReady()) return;
  setBusy(true);
  resetSteps();
  try {
    await makePlan();
    showTab('plan');
  } catch (e) {
    fail(e);
  } finally {
    setBusy(false);
  }
}

async function sync(dryRun = false) {
  if (!checkReady()) return;
  const profile = currentProfile();
  if (
    profile.pushMode === 'mirror' &&
    !dryRun &&
    !(await askConfirm({
      title: 'Mirror mode',
      text: 'Mirror mode deletes local items under your selected trees that do not exist in the cloud.',
      ok: 'Continue',
      danger: true,
    }))
  )
    return;
  const copy = isCopy();
  setBusy(true);
  resetSteps();
  showTab('log');
  $('summary').replaceChildren(el('span', { class: 'hint' }, 'Working…'));
  try {
    await makePlan({ dryRun });
    let extra = {};
    if (copy) {
      // Writing to a cloud environment: confirm with the plan in front of the user.
      setBusy(false);
      const ok = await confirmCopy(profile, state.planned);
      setBusy(true);
      if (!ok) {
        step('pull', 'skipped', 'not confirmed');
        $('summary').replaceChildren(el('span', { class: 'hint' }, 'Copy not started.'));
        return;
      }
      const id = $('tgtClientId').value.trim(),
        secret = $('tgtClientSecret').value.trim();
      extra = {
        confirm: profile.target,
        targetAuth: id && secret ? { mode: 'automation', clientId: id, clientSecret: secret } : { mode: 'cli' },
        remember: !!(id && secret),
      };
    }
    const r = await call(api.run, { profile, dryRun, ...extra });
    const needs = ((r.report && r.report.issues) || []).filter((i) => i.severity !== 'info');
    const notes = needs.length
      ? [
          el(
            'div',
            { class: 'attention' },
            `${needs.length} to review · `,
            el('button', { class: 'link', onclick: () => showTab('report') }, 'Open report'),
          ),
        ]
      : [];
    $('summary').replaceChildren(
      el(
        'div',
        { class: 'big-note ok' },
        copy
          ? `${r.pulled} items copied to ${profile.target}`
          : dryRun
            ? `Dry run: ${r.pulled} items pulled, nothing changed locally`
            : `${r.pulled} items synced to ${profile.target}`,
      ),
      ...summaryTags(state.planned),
      ...notes,
    );
    const noun = copy ? 'Copy' : 'Sync';
    toast(
      dryRun ? 'Dry run done.' : needs.length ? `${noun} done · ${needs.length} to review` : `${noun} done.`,
      needs.length ? '' : 'ok',
    );
    if (needs.length) showTab('report');
    state.project = await call(api.reloadProject);
    renderProfiles();
    renderLastSync(state.project.profiles.find((p) => p.name === $('profileSelect').value));
    state.planned = null; // force a fresh plan next time
  } catch (e) {
    fail(e);
  } finally {
    setBusy(false);
  }
}

function confirmCopy(profile, planned) {
  return new Promise((resolve) => {
    const d = $('copyDialog');
    const tgt = profile.target;
    const prod = !!(targetOption() && targetOption().dataset.prod);
    const s = planned.plan.summary || {};
    $('copyTitle').textContent = `Copy to ${tgt}?`;
    $('copyIntro').textContent = `From ${profile.source} into ${tgt}, with Sitecore's Content Transfer API.`;
    $('copyFacts').replaceChildren(
      el(
        'li',
        {},
        el('b', {}, `${planned.plan.includes.length} trees`),
        ` · ${s.selection || s.changed || 0} selected, ${(s.content || 0) + (s.media || 0)} datasources/media, ${(s.template || 0) + (s.layout || 0)} templates/renderings, ${s.ancestor || 0} parents`,
      ),
      el('li', {}, 'Same-ID items in ', el('b', {}, tgt), ' are updated; definitions only if missing'),
      el('li', {}, 'Nothing in ', el('b', {}, tgt), ' is deleted'),
    );
    $('copyProd').classList.toggle('hidden', !prod);
    $('copyTypeLabel').classList.toggle('hidden', !prod);
    $('copyTypeInput').value = '';
    $('copyGo').textContent = `Copy to ${tgt}`;
    $('copyGo').disabled = prod;
    const onType = () => {
      $('copyGo').disabled = prod && $('copyTypeInput').value.trim() !== tgt;
    };
    $('copyTypeInput').addEventListener('input', onType);
    d.returnValue = '';
    d.addEventListener(
      'close',
      () => {
        $('copyTypeInput').removeEventListener('input', onType);
        resolve(d.returnValue === 'copy');
      },
      { once: true },
    );
    d.showModal();
    if (prod) $('copyTypeInput').focus();
  });
}

// ---------- check setup ----------
// One-click fixes (src/core/fixes.js). Labels for buttons, and what the banner says while one runs.
const FIX_LABEL = {
  'cli-restore': 'Restore CLI',
  'cli-update': 'Update CLI',
  'plugins-install': 'Install plugins',
  'docker-start': 'Start Docker',
  'cert-trust': 'Trust certificate',
  'local-connect': 'Connect local CM',
  'cm-logs': 'Show CM log',
  login: 'Log in',
  'login-org': 'Log in again',
};
const FIX_PROGRESS = {
  'cli-restore': 'Restoring the Sitecore CLI…',
  'cli-update': 'Updating the Sitecore CLI…',
  'plugins-install': 'Installing CLI plugins…',
  'docker-start': 'Starting Docker…',
  'cert-trust': 'Trusting the local certificate…',
  'local-connect': 'Connecting your local CM…',
  'cm-logs': 'Reading the CM log…',
};
const PREFLIGHT_FIX = {
  'docker-down': 'docker-start',
  'cm-unhealthy': 'cm-logs',
  certificate: 'cert-trust',
  cli: 'cli-restore',
  endpoint: 'local-connect',
  'allow-write': 'local-connect',
};
const isLoginFix = (id) => id === 'login' || id === 'login-org';

/** Run one fix on the host. Progress comes in as 'fix' events (see onEvent). */
async function runFixOnHost(id) {
  state.fixing = { id, state: 'running', message: '' };
  updateActions();
  try {
    const r = await call(api.runFix, { id, target: $('target').value });
    state.fixing = null;
    toast(r.message || 'Fixed.', 'ok');
    return true;
  } catch (e) {
    state.fixing = { id, state: 'failed', message: e.message };
    return false;
  } finally {
    updateActions();
  }
}
async function runBannerFix(id) {
  if (state.fixing && state.fixing.state === 'running') return;
  if (isLoginFix(id)) return startLogin({ switchOrg: id === 'login-org' });
  const f = FIX_LABEL[id];
  if (id === 'cli-update') {
    if (!(await askConfirm({ title: `${f}?`, text: FIX_CONFIRM[id], ok: f }))) return;
  }
  if (await runFixOnHost(id)) {
    if (id === 'local-connect') await refreshAfterLogin(true);
    else await checkLocal();
  }
}
const FIX_CONFIRM = {
  'cli-update':
    'Updates the Sitecore CLI in .config/dotnet-tools.json and the plugins in sitecore.json. Commit those files so your team gets the same version.',
};

const DOCTOR_LABELS = [
  ['project', 'Project'],
  ['cli', 'Sitecore CLI'],
  ['plugins', 'CLI plugins'],
  ['login', 'Cloud login'],
  ['docker', 'Docker'],
  ['local-cm', 'Local CM'],
  ['base-image', 'CM base image'],
];
async function openDoctor() {
  if (!state.project) {
    toast('Open your project first.', 'err');
    return;
  }
  const d = $('doctorDialog');
  if (!d.open) {
    if ($('connDialog').open) $('connDialog').close();
    d.showModal();
  }
  const ICON = { ok: '✓', warn: '!', fail: '✕', skip: '–', wait: '…' };
  const busy = () => !!(state.fixing && state.fixing.state === 'running');
  const setBusy = (on) => {
    for (const b of d.querySelectorAll('.fix-btn, #doctorFixAll, #doctorAgain')) b.disabled = on;
  };
  const fixRow = async (c, rowEl) => {
    if (busy()) return;
    const a = c.action;
    if (isLoginFix(a.id)) {
      d.close();
      return startLogin({ switchOrg: a.id === 'login-org' });
    }
    if (a.confirm && !(await askConfirm({ title: `${a.label}?`, text: a.confirm, ok: a.label }))) return;
    const prog = rowEl.querySelector('.fix-progress');
    prog.className = 'fix-progress';
    prog.textContent = FIX_PROGRESS[a.id] || 'Fixing…';
    state.fixRow = prog;
    setBusy(true);
    const ok = await runFixOnHost(a.id);
    state.fixRow = null;
    if (!ok) {
      prog.className = 'fix-progress err';
      prog.textContent = String(state.fixing.message).slice(0, 400);
      state.fixing = null;
      updateActions();
      setBusy(false);
      return false;
    }
    checkLocal({ quiet: true });
    await openDoctor();
    return true;
  };
  const row = (c) => {
    const r = el(
      'div',
      { class: `doctor-row ${c.status}` },
      el('span', { class: 'ico' }, ICON[c.status] || '?'),
      el('span', { class: 'lbl' }, c.label),
      el(
        'div',
        {},
        el('div', { class: 'det' }, c.detail || ''),
        c.evidence ? el('div', { class: 'evidence', title: c.evidence }, c.evidence) : '',
        c.fix && c.status !== 'ok' && (!c.action || c.id === 'local-cm')
          ? el('div', { class: 'fix' }, el('b', {}, 'Fix: '), c.fix)
          : '',
        el('div', { class: 'fix-progress hidden' }),
      ),
      c.action
        ? el(
            'button',
            {
              type: 'button',
              class: `btn small fix-btn ${c.status === 'fail' ? 'primary' : ''}`,
              title: c.fix || '',
              onclick: () => fixRow(c, r),
            },
            c.action.label,
          )
        : el('span'),
    );
    return r;
  };
  $('doctorList').replaceChildren(
    ...DOCTOR_LABELS.map(([id, label]) => row({ id, label, status: 'wait', detail: 'Checking…' })),
  );
  $('doctorSummary').className = 'status';
  $('doctorSummary').textContent = 'Checking…';
  $('doctorAgain').disabled = true;
  $('doctorFixAll').classList.add('hidden');
  try {
    const r = await call(api.doctor, { source: $('source').value, target: isCopy() ? '' : $('target').value });
    const rows = r.checks.map((c) => ({ c, el: row(c) }));
    $('doctorList').replaceChildren(...rows.map((x) => x.el));
    const { ok, warn, fail: bad } = r.summary;
    $('doctorSummary').className = `status ${bad ? 'err' : warn ? '' : 'ok'}`;
    $('doctorSummary').textContent = bad
      ? `${nOf(bad, 'problem')} to fix · ${ok} ok`
      : warn
        ? `Ready, with ${nOf(warn, 'warning')}`
        : 'Everything looks good.';
    // Fix all: every fix that doesn't need asking, in order; the login (browser) goes last.
    const auto = rows.filter((x) => x.c.action && !x.c.action.confirm && x.c.status === 'fail');
    const fa = $('doctorFixAll');
    fa.classList.toggle('hidden', auto.length < 2);
    fa.onclick = async () => {
      for (const x of auto.filter((y) => !isLoginFix(y.c.action.id))) {
        const prog = x.el.querySelector('.fix-progress');
        prog.className = 'fix-progress';
        prog.textContent = FIX_PROGRESS[x.c.action.id] || 'Fixing…';
        state.fixRow = prog;
        setBusy(true);
        const okFix = await runFixOnHost(x.c.action.id);
        state.fixRow = null;
        if (!okFix) {
          prog.className = 'fix-progress err';
          prog.textContent = String(state.fixing.message).slice(0, 400);
          state.fixing = null;
          updateActions();
          setBusy(false);
          return;
        }
        prog.className = 'fix-progress ok';
        prog.textContent = 'Done';
      }
      const login = auto.find((y) => isLoginFix(y.c.action.id));
      if (login) {
        d.close();
        checkLocal({ quiet: true });
        return startLogin({ switchOrg: login.c.action.id === 'login-org' });
      }
      checkLocal({ quiet: true });
      await openDoctor();
    };
  } catch (e) {
    $('doctorSummary').className = 'status err';
    $('doctorSummary').textContent = e.message;
  } finally {
    $('doctorAgain').disabled = false;
  }
}

function fail(e) {
  if (e.code === 'PREFLIGHT') checkLocal(); // show the problem and its fix at the top of the Sync card
  if (e.cancelled) {
    const running = $('steps').querySelector('li.running, li.waiting');
    if (running) {
      running.className = 'skipped';
      running.querySelector('small')?.remove();
      running.append(el('small', {}, 'cancelled'));
    }
    $('summary').replaceChildren(
      el('div', { class: 'big-note' }, 'Cancelled'),
      el('span', { class: 'hint' }, e.message),
    );
    toast(e.message);
    logLine({ level: 'warn', message: e.message, at: new Date().toISOString() });
    state.planned = null;
    return;
  }
  const msg = firstSentence(e.message, 200);
  const stopped = isCopy() ? 'Copy stopped' : 'Sync stopped';
  if (e.code === 'PREFLIGHT') {
    $('summary').replaceChildren(el('span', { class: 'hint' }, 'Not started: see the Sync panel.'));
    logLine({ level: 'err', message: e.message, at: new Date().toISOString() });
    return;
  }
  $('summary').replaceChildren(
    el('div', { class: 'big-note err' }, stopped),
    el('span', { class: 'hint', title: e.message }, msg),
    el(
      'div',
      { class: 'attention' },
      el('button', { class: 'link', onclick: () => showTab('report') }, 'Report'),
      ' · ',
      el('button', { class: 'link', onclick: () => showTab('log') }, 'Log'),
      ' · ',
      el('button', { class: 'link', onclick: openDoctor }, 'Check setup'),
    ),
  );
  toast(stopped, 'err');
  logLine({ level: 'err', message: e.message, at: new Date().toISOString() });
}

function summaryTags(p) {
  if (!p) return [];
  return Object.entries(p.plan.summary)
    .filter(([k]) => k !== 'total')
    .map(([k, v]) => el('span', { class: `tag ${k}` }, `${v} ${label(k, v)}`));
}
function label(k, n) {
  const map = {
    template: 'template',
    layout: 'rendering',
    media: 'media',
    content: 'datasource',
    selection: 'selected',
    changed: 'changed',
    ancestor: 'parent folder',
  };
  const w = map[k] || k;
  return n === 1 || ['media', 'selected', 'changed'].includes(w) ? w : `${w}s`;
}

function renderPlan(p) {
  const inc = p.plan.includes;
  $('planCount').textContent = inc.length;
  $('summary').replaceChildren(
    el(
      'div',
      { class: 'big-note' },
      p.mode === 'delta'
        ? `${nOf(p.changed.length, 'changed item')} since ${fmtDate(p.since)}${
            p.changedByLanguage && Object.keys(p.changedByLanguage).length
              ? `: ${Object.entries(p.changedByLanguage)
                  .map(([l, n]) => `${l} ${n}`)
                  .join(' · ')}`
              : ''
          }`
        : `${inc.length} includes planned`,
    ),
    ...summaryTags(p),
    p.alreadyLocal
      ? el(
          'span',
          { class: 'tag ancestor', title: 'Already there with the same ID, so left out' },
          isCopy() ? `${p.alreadyLocal} already in ${$('target').value}` : `${p.alreadyLocal} already local`,
        )
      : '',
    p.deletions && p.deletions.deleted.length
      ? el(
          'span',
          { class: 'tag layout', title: p.deletions.deleted.map((d) => d.path).join('\n') },
          `${p.deletions.deleted.length} deleted in cloud → Recycle Bin`,
        )
      : '',
  );
  const rows = inc.map((i) =>
    el(
      'tr',
      {},
      el('td', {}, el('span', { class: `tag ${i.kind}` }, label(i.kind, 1))),
      el('td', { class: 'path', title: i.reason }, i.path),
      el(
        'td',
        { class: 'ops' },
        i.scope === 'SingleItem' ? 'item' : i.scope === 'ItemAndChildren' ? '+ children' : '+ all below',
      ),
      el(
        'td',
        { class: `ops ${i.allowedPushOperations.includes('Delete') ? 'del' : ''}` },
        { CreateOnly: 'create if missing', CreateAndUpdate: 'create / update', CreateUpdateAndDelete: 'mirror' }[
          i.allowedPushOperations
        ],
      ),
    ),
  );
  $('planBody').replaceChildren(
    el(
      'table',
      { class: 'plan' },
      el(
        'thead',
        {},
        el('tr', {}, el('th', {}, 'Kind'), el('th', {}, 'Path'), el('th', {}, 'Scope'), el('th', {}, 'Push')),
      ),
      el('tbody', {}, rows),
    ),
  );
}

// While a preview or sync runs, nothing that feeds it can change: project, connection, site,
// tree, selection, profile and options are locked. Only Cancel (and a conflict answer) work.
const LOCK_INERT = ['pathInput', 'sites', 'tree', 'selection'];
const LOCK_DISABLE = [
  'syncBtn',
  'previewBtn',
  'dryRunBtn',
  'profileSelect',
  'saveProfile',
  'deleteProfile',
  'projectPill',
  'connPill',
  'optDelta',
  'maskOn',
  'includeMedia',
  'welcomeOpen',
];
// On a narrow screen Activity sits below the fold: bring it into view when a run starts.
function revealActivity() {
  const a = document.querySelector('.activity-pane');
  if (!a) return;
  const r = a.getBoundingClientRect();
  if (r.top > window.innerHeight - 160 || r.bottom < 80) a.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function setBusy(b) {
  state.busy = b;
  if (b) revealActivity();
  document.body.classList.toggle('locked', b);
  for (const id of LOCK_INERT) {
    const x = $(id);
    if (x) x.inert = b;
  }
  for (const id of LOCK_DISABLE) {
    const x = $(id);
    if (x) x.disabled = b;
  }
  if (b && $('connDialog').open) $('connDialog').close();
  $('syncBtn').textContent = b ? 'Working…' : isCopy() ? `Copy to ${$('target').value}` : 'Sync to local';
  const c = $('cancelBtn');
  c.classList.toggle('hidden', !b);
  c.disabled = false;
  c.textContent = 'Cancel';
  $('syncReason').classList.toggle('hidden', b || $('syncReason').classList.contains('hidden'));
  if (!b) {
    updateActions();
    if (state.connected) checkLocal({ quiet: true });
  }
}

async function cancelRun() {
  if (!state.busy) return;
  const c = $('cancelBtn');
  c.disabled = true;
  c.textContent = 'Cancelling…';
  logLine({ level: 'warn', message: 'Cancelling… stopping the current step.', at: new Date().toISOString() });
  try {
    await api.cancel();
  } catch {
    /* the run ends either way */
  }
}

function resetSteps() {
  for (const li of $('steps').children) {
    li.className = '';
    li.querySelector('small')?.remove();
  }
  const mask = $('steps').querySelector('[data-step=mask]');
  if (mask) mask.classList.toggle('hidden', isCopy()); // copy mode has no Mask step
}
function step(id, status, detail) {
  const li = $('steps').querySelector(`[data-step=${id}]`);
  if (!li) return;
  li.className = status;
  li.querySelector('small')?.remove();
  if (detail) li.append(el('small', { title: detail }, detail));
}

function onEvent(e) {
  if (e.type === 'log') logLine(e);
  if (e.type === 'login') {
    onLoginEvent(e).catch((err) => toast(err.message, 'err'));
    return;
  }
  if (e.type === 'fix') {
    if (e.state === 'running' && e.message) {
      if (state.fixing && state.fixing.id === e.id) {
        state.fixing.message = e.message;
        updateActions();
      }
      if (state.fixRow) state.fixRow.textContent = e.message;
    }
    return;
  }
  if (e.type === 'step' && e.id !== 'prepare') step(e.id, e.status, e.detail);
  if (e.type === 'report') renderReport(e.report);
  if (e.type === 'cancelled') logLine({ level: 'warn', message: e.message, at: e.at });
  if (e.type === 'error') {
    const running = $('steps').querySelector('li.running');
    if (running) running.className = 'error';
  }
}

function logLine(e) {
  const body = $('logBody');
  body.append(
    el(
      'div',
      { class: e.level === 'cmd' ? 'cmd' : e.level === 'warn' ? 'warn' : e.level === 'err' ? 'err' : '' },
      el('time', {}, fmtTime(e.at)),
      e.message,
    ),
  );
  while (body.childElementCount > 4000) body.firstChild.remove();
  body.scrollTop = body.scrollHeight;
}

function showTab(name) {
  for (const b of $('tabs').querySelectorAll('button[data-tab]')) b.classList.toggle('on', b.dataset.tab === name);
  for (const b of document.querySelectorAll('.tab-body')) b.classList.toggle('hidden', b.dataset.body !== name);
}

// ---------- report ----------
const TYPE_LABEL = {
  orphan: 'Skipped: orphaned item',
  'cloud-duplicate': 'Skipped: duplicate name in cloud',
  'media-skipped': 'Media not synced',
  'broken-clone': 'Clone source missing',
  'clone-unlinked': 'Clone not linked',
  'invalid-file': 'Skipped: invalid file',
  'copy-validation': 'Check in target',
  'copy-partial': 'Not all items copied',
  'conflict-replaced': 'Replaced local item',
  progressive: 'Smaller batches',
  'conflict-kept': 'Kept local item',
  'conflict-pending': 'Conflict (dry run)',
  'deleted-in-cloud': 'Removed: deleted in cloud',
  'deleted-in-cloud-pending': 'Deleted in cloud (dry run)',
  'deleted-in-cloud-manual': 'Deleted in cloud: remove manually',
  'language-added': 'Added language',
  'language-check': 'Check language',
  notice: 'Notice',
  error: 'Sync stopped',
};
let lastReport = null;
function renderReport(rep) {
  lastReport = rep;
  const box = $('reportBody');
  if (!rep) {
    box.replaceChildren(
      el(
        'div',
        { class: 'empty small' },
        'After a sync, every item that needs attention is listed here with how to fix it.',
      ),
    );
    $('reportCount').textContent = '0';
    return;
  }
  const warn = rep.issues.filter((i) => i.severity === 'warning').length;
  $('reportCount').textContent = String(rep.issues.filter((i) => i.severity !== 'info').length);
  const status =
    rep.status === 'failed'
      ? ['err', 'Failed']
      : rep.status === 'cancelled'
        ? ['warn', 'Cancelled']
        : warn
          ? ['warn', 'Completed with warnings']
          : ['ok', 'Completed'];
  const c = rep.counts || {};
  box.replaceChildren(
    el(
      'div',
      { class: 'report-head' },
      el('span', { class: `badge ${status[0]}` }, status[1]),
      el(
        'span',
        { class: 'hint grow' },
        rep.kind === 'copy'
          ? `${fmtDate(rep.at)} · ${rep.source} → ${rep.target} (cloud) · ${c.exported || 0} exported · ${c.imported || 0} imported · ${c.alreadyInTarget || 0} already in target · ${c.skippedItems || 0} not copied`
          : `${fmtDate(rep.at)} · ${rep.source} → ${rep.target}${rep.dryRun ? ' · dry run' : ''} · ${c.pulledFiles || 0} pulled · ${c.alreadyLocal || 0} already on machine · ${c.skippedItems || 0} skipped · ${c.deletedInCloud || 0} deleted in cloud`,
      ),
      el('button', { class: 'btn small', onclick: saveReport }, 'Save report…'),
    ),
    rep.issues.length
      ? el(
          'table',
          { class: 'plan report' },
          el(
            'thead',
            {},
            el(
              'tr',
              {},
              el('th', {}, 'Type'),
              el('th', {}, 'Item'),
              el('th', {}, 'What happened'),
              el('th', {}, 'How to fix'),
            ),
          ),
          el(
            'tbody',
            {},
            rep.issues.map((i) =>
              el(
                'tr',
                { class: `sev-${i.severity}` },
                el('td', {}, el('span', { class: 'tag' }, TYPE_LABEL[i.type] || i.type)),
                el(
                  'td',
                  { class: 'path' },
                  i.path || '—',
                  i.id ? el('div', { class: 'ops' }, `ID ${i.id}`) : '',
                  i.templateId ? el('div', { class: 'ops' }, `template ${i.templateId}`) : '',
                ),
                el('td', {}, i.detail, i.more ? el('div', { class: 'ops', title: i.more }, i.more) : ''),
                el('td', { class: 'fix' }, i.fix || ''),
              ),
            ),
          ),
        )
      : el(
          'div',
          { class: 'empty small' },
          rep.kind === 'copy'
            ? 'Nothing needed attention. Everything selected was copied.'
            : 'Nothing needed attention. Everything selected was synced.',
        ),
  );
}
async function saveReport() {
  if (!lastReport) return;
  try {
    const f = await call(api.saveReport, { report: lastReport });
    if (f) toast(`Report saved: ${f}`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  }
}

async function offerLegacyCleanup(info) {
  if (!info.legacy) return;
  const mb = (info.legacy.bytes / 1048576).toFixed(1);
  if (
    await askConfirm({
      title: 'Remove the old .devsync folder?',
      text: `An older DevSync version created "${info.legacy.path}" inside your project (${mb} MB). DevSync now keeps its files outside your repo, and your profiles were moved over.`,
      ok: 'Delete the old folder',
      danger: true,
    })
  ) {
    try {
      await call(api.removeLegacy);
      toast('Removed the old .devsync folder from your project.', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  }
}

// ---------- conflicts ----------
function showConflicts(list) {
  const total = list.reduce((a, c) => a + (c.localItems || 1), 0);
  $('conflictIntro').textContent =
    `${list.length} path${list.length === 1 ? '' : 's'} already exist locally with a different ID, so the cloud items can't be pushed over them (${total} local item${total === 1 ? '' : 's'}).`;
  $('conflictList').replaceChildren(
    ...list.map((c) =>
      el(
        'div',
        { class: 'conflict-row' },
        el('span', { class: `tag ${c.kind}` }, label(c.kind === 'content' ? 'content' : c.kind, 1)),
        el(
          'div',
          {},
          el('div', { class: 'p' }, c.path),
          el('div', { class: 'ids' }, `local ${c.localId} · cloud ${c.cloudId}`),
        ),
        el('span', { class: 'n' }, c.localItems != null ? nOf(c.localItems, 'local item') : ''),
      ),
    ),
  );
  $('conflictTplWarn').classList.toggle('hidden', !list.some((c) => c.kind === 'template' || c.kind === 'layout'));
  const d = $('conflictDialog');
  d.returnValue = '';
  d.addEventListener(
    'close',
    () => {
      const decision = ['replace', 'skip'].includes(d.returnValue) ? d.returnValue : 'cancel';
      api.resolveConflicts({ decision, remember: false });
    },
    { once: true },
  );
  showTab('log');
  d.showModal();
}

// ---------- wiring ----------
function wire() {
  wireGutters();
  $('projectPill').addEventListener('click', pickProject);
  $('welcomeOpen').addEventListener('click', pickProject);
  $('connPill').addEventListener('click', () => $('connDialog').showModal());
  $('authMode').addEventListener('click', (e) => {
    const m = e.target.dataset && e.target.dataset.mode;
    if (m) setAuthMode(m);
  });
  $('source').addEventListener('change', () => {
    state.connected = false;
    state.connectError = null;
    state.local = null;
    renderConn();
    setStatus('');
    loadRememberedCreds();
    updateActions();
  });
  $('target').addEventListener('change', () => {
    saveSettings({ lastTarget: $('target').value });
    state.planned = null;
    renderConn();
    renderMode();
    if (state.connected) checkLocal();
  });
  $('doctorBtn').addEventListener('click', openDoctor);
  $('readyCmdCopy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('readyCmdText').textContent);
      $('readyCmdCopy').textContent = 'Copied';
    } catch {
      $('readyCmdCopy').textContent = 'Select and copy';
    }
    setTimeout(() => {
      $('readyCmdCopy').textContent = 'Copy';
    }, 1500);
  });
  $('reloginBtn').addEventListener('click', startRelogin);
  // Coming back to DevSync (e.g. after logging in in a terminal): pick up a changed login.
  window.addEventListener('focus', () => {
    refreshAfterLogin(false);
    if (Array.isArray(state.local) && state.local.length) checkLocal({ quiet: true });
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshAfterLogin(false);
  });
  $('doctorLink').addEventListener('click', openDoctor);
  $('doctorAgain').addEventListener('click', openDoctor);
  $('connectBtn').addEventListener('click', () => connect());
  $('toggleAddEnv').addEventListener('click', () => $('addEnv').classList.toggle('hidden'));
  $('loadProjects').addEventListener('click', loadCloudProjects);
  $('cloudProject').addEventListener('change', loadCloudEnvironments);
  $('connectManual').addEventListener('click', () => addEnvironment($('envIdManual').value.trim()));
  $('pathInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.value.trim()) findOrGo(e.target.value.trim());
    if (e.key === 'Escape' && state.searching) {
      e.preventDefault();
      loadTreeRoot(state.treeRoot || '/sitecore/content');
    }
  });
  $('profileSelect').addEventListener('change', (e) => {
    const p = (state.project?.profiles || []).find((x) => x.name === e.target.value);
    saveSettings({ lastProfile: e.target.value });
    if (p) applyProfile(p);
    else renderLastSync(null);
    $('deleteProfile').classList.toggle('hidden', !e.target.value);
  });
  $('saveProfile').addEventListener('click', saveProfile);
  $('deleteProfile').addEventListener('click', deleteProfile);
  $('syncBtn').addEventListener('click', () => sync(false));
  $('previewBtn').addEventListener('click', preview);
  $('dryRunBtn').addEventListener('click', () => sync(true));
  $('cancelBtn').addEventListener('click', cancelRun);
  $('openWs').addEventListener('click', () => api.openWorkspace());
  $('tabs').addEventListener('click', (e) => {
    const t = e.target.closest('button[data-tab]');
    if (t) showTab(t.dataset.tab);
  });
  api.onEvent(onEvent);
  api.onConflicts(showConflicts);
  if (api.onCommand) api.onCommand((cmd) => externalCommand(cmd).catch((e) => toast(e.message, 'err')));
}

// ---------- commands from the host (VS Code: "Pull latest" on a .yml, Page Builder links, re-login) ----------
async function externalCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') return;
  await started;
  if (cmd.type === 'reconnect') {
    // Only this project's user.json counts, and not while DevSync runs the login itself.
    const norm = (x) =>
      String(x || '')
        .replace(/\\/g, '/')
        .replace(/\/+$/, '')
        .toLowerCase();
    if (cmd.file && state.project && norm(cmd.file) !== `${norm(state.project.root)}/.sitecore/user.json`) return;
    if (state.login) return;
    // After a CLI login (user.json changed): reload the environments, then reconnect.
    if (state.project && !state.busy) {
      lastRefresh = 0;
      await refreshAfterLogin(!!cmd.force || !state.connected);
    }
    return;
  }
  if (cmd.type === 'doctor') {
    await openDoctor();
    return;
  }
  if (cmd.type === 'login') {
    if (!state.login) await startLogin();
    return;
  }
  if (cmd.type !== 'sync') return;
  if (state.busy) {
    toast('A sync is running. Try again when it finishes.', 'err');
    return;
  }
  if (!state.project) {
    toast('Open your project first.', 'err');
    return;
  }
  if (cmd.source && $('source').value !== cmd.source) {
    if (![...$('source').options].some((o) => o.value === cmd.source)) {
      toast(`${cmd.source} isn't connected to this project.`, 'err');
      return;
    }
    $('source').value = cmd.source;
    state.connected = false;
  }
  if (!state.connected) await connect({ silent: true });
  if (!state.connected) {
    openConnectionIfNeeded();
    return;
  }
  const items = [];
  for (const it of cmd.items || []) {
    let node = it;
    if (!it.path) {
      node = await call(api.children, { id: it.id, language: cmd.language }).catch(() => null);
      if (!node) {
        toast(`Item ${it.id} was not found in ${$('source').value}.`, 'err');
        return;
      }
    }
    items.push({
      id: node.id,
      path: node.path,
      name: node.name || node.path.split('/').pop(),
      scope: it.scope || 'SingleItem',
    });
  }
  if (!items.length) return;
  state.selections = new Map(items.map((i) => [i.id, i]));
  $('profileSelect').value = '';
  renderLastSync(null);
  renderSelection();
  syncTreeChecks();
  if (cmd.label) toast(cmd.label);
  if (cmd.preview) await preview();
  else await sync(false);
}

// ---------- resizable panes ----------
// Drag (or use the arrow keys on) a separator to resize; double-click resets it. Sizes are CSS
// variables on #main, remembered in settings, and re-clamped when the window size changes.
const LAYOUT_VARS = ['--col-tree', '--col-sync', '--col-left', '--row-tree', '--tree-h'];
let layoutVals = {};
const layoutMode = () => (window.innerWidth <= 860 ? 'narrow' : window.innerWidth <= 1280 ? 'medium' : 'wide');
const clampN = (v, lo, hi) => Math.round(Math.max(lo, Math.min(hi, v)));

function applyLayout() {
  const main = $('main');
  for (const k of LAYOUT_VARS) {
    if (layoutVals[k]) main.style.setProperty(k, layoutVals[k]);
    else main.style.removeProperty(k);
  }
  const rows = !!layoutVals['--row-tree'];
  main.classList.toggle('rows-set', rows);
  if (rows) main.style.setProperty('--row-sync', 'minmax(140px, 1fr)');
  else main.style.removeProperty('--row-sync');
}
function setLayoutVar(k, px) {
  if (px == null) delete layoutVals[k];
  else layoutVals[k] = `${px}px`;
  applyLayout();
}
function saveLayout() {
  saveSettings({ layout: { ...layoutVals } });
}

function resizePanes(g, x, y) {
  const main = $('main');
  const r = main.getBoundingClientRect();
  const cs = getComputedStyle(main);
  const pad = parseFloat(cs.paddingLeft) || 0;
  const mode = layoutMode();
  const tree = main.querySelector('.pane').getBoundingClientRect();
  if (g === 'g1' && mode === 'wide') {
    setLayoutVar('--col-tree', clampN(x - r.left - pad - 7, 260, r.width - 2 * pad - 28 - 320 - 360));
  } else if (g === 'g2' && mode === 'wide') {
    const sync = document.querySelector('.sync-pane').getBoundingClientRect();
    setLayoutVar('--col-sync', clampN(x - sync.left - 7, 320, r.right - pad - 360 - 14 - sync.left));
  } else if (g === 'g2' && mode === 'medium') {
    setLayoutVar('--col-left', clampN(x - r.left - pad - 6, 300, r.width - 2 * pad - 12 - 360));
  } else if (g === 'g3' && mode === 'medium') {
    setLayoutVar('--row-tree', clampN(y - tree.top - 6, 140, main.clientHeight - 2 * pad - 12 - 140));
  } else if (g === 'g3' && mode === 'narrow') {
    setLayoutVar('--tree-h', clampN(y - tree.top - 6, 200, window.innerHeight * 0.85));
  }
}
function resetGutter(g) {
  const mode = layoutMode();
  const key = {
    g1: '--col-tree',
    g2: mode === 'wide' ? '--col-sync' : '--col-left',
    g3: mode === 'narrow' ? '--tree-h' : '--row-tree',
  }[g];
  setLayoutVar(key, null);
}
// After a window resize, pull saved sizes back inside what fits.
function clampLayout() {
  for (const g of document.querySelectorAll('.gutter')) {
    if (!g.offsetParent) continue;
    const b = g.getBoundingClientRect();
    const mode = layoutMode();
    const relevant =
      (g.dataset.g === 'g1' && layoutVals['--col-tree']) ||
      (g.dataset.g === 'g2' && layoutVals[mode === 'wide' ? '--col-sync' : '--col-left']) ||
      (g.dataset.g === 'g3' && layoutVals[mode === 'narrow' ? '--tree-h' : '--row-tree']);
    if (relevant) resizePanes(g.dataset.g, b.left + b.width / 2, b.top + b.height / 2);
  }
}
// Show a divider above the pinned Sync button only when the panel actually scrolls.
function watchSyncScroll() {
  const pane = document.querySelector('.sync-pane');
  const update = () =>
    pane.classList.toggle(
      'scrolls',
      pane.scrollHeight > pane.clientHeight + 2 && pane.scrollTop + pane.clientHeight < pane.scrollHeight - 2,
    );
  pane.addEventListener('scroll', update);
  new ResizeObserver(update).observe(pane);
  new MutationObserver(update).observe(pane, { childList: true, subtree: true });
}
function wireGutters() {
  watchSyncScroll();
  for (const g of document.querySelectorAll('.gutter')) {
    g.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      try {
        g.setPointerCapture(e.pointerId);
      } catch {
        /* synthetic or already released pointer */
      }
      g.classList.add('dragging');
      document.body.classList.add('resizing', g.classList.contains('v') ? 'v-resize' : 'h-resize');
      const move = (ev) => resizePanes(g.dataset.g, ev.clientX, ev.clientY);
      const up = () => {
        g.removeEventListener('pointermove', move);
        g.removeEventListener('pointerup', up);
        g.removeEventListener('pointercancel', up);
        g.classList.remove('dragging');
        document.body.classList.remove('resizing', 'v-resize', 'h-resize');
        saveLayout();
      };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', up);
      g.addEventListener('pointercancel', up);
    });
    g.addEventListener('dblclick', () => {
      resetGutter(g.dataset.g);
      saveLayout();
    });
    g.addEventListener('keydown', (e) => {
      const dir = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
      if (!dir) return;
      e.preventDefault();
      const d = dir * (e.shiftKey ? 64 : 16);
      const b = g.getBoundingClientRect();
      resizePanes(g.dataset.g, b.left + b.width / 2 + d, b.top + b.height / 2 + d);
      saveLayout();
    });
  }
  let t;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(clampLayout, 120);
  });
}

// ---------- startup: reopen last project and reconnect ----------
async function start() {
  try {
    await startInner();
  } finally {
    markStarted();
  }
}
async function startInner() {
  wire();
  if (window.__DEVSYNC_DEMO__) $('demoBadge').classList.remove('hidden');
  try {
    state.settings = (await call(api.getSettings)) || {};
  } catch {
    state.settings = {};
  }
  layoutVals = { ...(state.settings.layout || {}) };
  applyLayout();
  setAuthMode(state.settings.authMode || 'cli', false);
  let info = null;
  try {
    info = await call(api.lastProject);
  } catch (e) {
    toast(e.message, 'err');
  }
  if (!info) {
    $('welcome').classList.remove('hidden');
    updateActions();
    return;
  }
  applyProject(info);
  const prof = (info.profiles || []).find((p) => p.name === state.settings.lastProfile);
  if (prof) applyProfile(prof);
  // Reconnect automatically when we can do it without asking.
  const canAuto = $('source').value && (state.authMode === 'cli' || (await loadRememberedCreds()));
  if (canAuto && state.settings.autoConnect !== false) await connect({ silent: true });
  else openConnectionIfNeeded();
}

start();
