'use strict';

const { loginCommand } = require('./cliForm');

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { isLocalHost, resolveEndpoint, isLoginEndpoint, getEndpoint } = require('./project');
const { projectDataDir } = require('./paths');
const { CancelledError } = require('./util');

// Stop a CLI command that prints nothing for this long (it is waiting on something it will never get).
const CLI_IDLE_MS = Number(process.env.DEVSYNC_CLI_IDLE_MS) || 10 * 60 * 1000;

const NAMESPACE = 'DevSync';
const ITEMS_DIR = 'items';
const TOKEN_KEY = /token|expires|lastupdated/i;

/**
 * DevSync runs the Sitecore CLI inside a private workspace in its app-data folder (see paths.js),
 * never inside your project. The workspace holds only DevSync's generated module, so:
 *  - your repo's sitecore.json and *.module.json files are never touched, and
 *  - SCS's rule that an item appears in only one include can't clash with your modules.
 * The project's .config/dotnet-tools.json and nuget.config are copied in, so "dotnet sitecore"
 * resolves the same CLI version and plugins as in your project.
 */
function prepareWorkspace(project, moduleJson, { sourceName, dirName = 'workspace' } = {}) {
  const base = projectDataDir(project.root);
  const ws = path.join(base, dirName);
  fs.mkdirSync(path.join(ws, '.sitecore'), { recursive: true });
  // Same CLI tool version and plugin feeds as the project.
  const manifest = path.join(project.root, '.config', 'dotnet-tools.json');
  if (fs.existsSync(manifest)) {
    fs.mkdirSync(path.join(ws, '.config'), { recursive: true });
    fs.copyFileSync(manifest, path.join(ws, '.config', 'dotnet-tools.json'));
  }
  for (const n of ['nuget.config', 'NuGet.Config', 'NuGet.config']) {
    const f = path.join(project.root, n);
    if (fs.existsSync(f)) {
      fs.copyFileSync(f, path.join(ws, 'nuget.config'));
      break;
    }
  }

  const sj = project.sitecoreJson;
  const sitecoreJson = {
    modules: [`${NAMESPACE}.module.json`],
    plugins: sj.plugins || [],
    serialization: { ...(sj.serialization || {}), defaultModuleRelativeSerializationPath: ITEMS_DIR },
  };
  // Progressive metadata pull (CLI 6.0.23+): many small metadata requests instead of one that can
  // time out on big syncs. On after a sync timed out (remembered per project), unless the repo's
  // own sitecore.json decides.
  if (
    sitecoreJson.serialization.progressiveMetadataPull === undefined &&
    getPref(project.root, 'progressiveMetadataPull') &&
    cliSupportsProgressive(project.root) !== false
  ) {
    sitecoreJson.serialization.progressiveMetadataPull = true;
  }
  if (sj.settings) sitecoreJson.settings = sj.settings;
  fs.writeFileSync(path.join(ws, 'sitecore.json'), JSON.stringify(sitecoreJson, null, 2));
  fs.writeFileSync(path.join(ws, `${NAMESPACE}.module.json`), JSON.stringify(moduleJson, null, 2));

  // Copy the CLI connection settings and schemas so endpoint names work unchanged.
  // The Sitecore CLI refuses even "ser pull" unless the endpoint has allowWrite: true.
  // So allowWrite is enabled for the source *only in this private copy*. The user's own
  // user.json stays read-only, and DevSync never runs push against the source (see executeSync).
  if (project.hasUserJson) {
    const copy = JSON.parse(fs.readFileSync(project.userJsonPath, 'utf8').replace(/^\uFEFF/, ''));
    const key =
      sourceName && Object.keys(copy.endpoints || {}).find((k) => k.toLowerCase() === sourceName.toLowerCase());
    if (key) copy.endpoints[key].allowWrite = true;
    fs.writeFileSync(path.join(ws, '.sitecore', 'user.json'), JSON.stringify(copy, null, 2));
  }
  const schemas = path.join(project.root, '.sitecore', 'schemas');
  if (fs.existsSync(schemas)) fs.cpSync(schemas, path.join(ws, '.sitecore', 'schemas'), { recursive: true });

  // Start each run from an empty items folder.
  const itemsDir = path.join(ws, ITEMS_DIR);
  fs.rmSync(itemsDir, { recursive: true, force: true });
  return { dir: ws, itemsDir, base };
}

/** Refuse any run whose push target isn't a local CM. This is DevSync's core promise. */
/** Per-project DevSync settings kept with its data (not in the repo). */
function prefsFile(root) {
  return path.join(projectDataDir(root), 'sync-settings.json');
}
function getPref(root, key) {
  try {
    return JSON.parse(fs.readFileSync(prefsFile(root), 'utf8'))[key];
  } catch {
    return undefined;
  }
}
function setPref(root, key, value) {
  let d = {};
  try {
    d = JSON.parse(fs.readFileSync(prefsFile(root), 'utf8'));
  } catch {
    /* new */
  }
  d[key] = value;
  fs.writeFileSync(prefsFile(root), JSON.stringify(d, null, 2));
}

/** The Sitecore CLI version in the project's tool manifest, e.g. "6.0.23" (null if unknown). */
function cliVersion(root) {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(root, '.config', 'dotnet-tools.json'), 'utf8'));
    const t = Object.entries(m.tools || {}).find(([k]) => k.toLowerCase() === 'sitecore.cli');
    return t ? String(t[1].version || '') || null : null;
  } catch {
    return null;
  }
}
function versionAtLeast(v, min) {
  const a = String(v)
    .split(/[.-]/)
    .map((x) => parseInt(x, 10) || 0);
  const b = min.split('.').map(Number);
  for (let i = 0; i < b.length; i++) {
    if ((a[i] || 0) !== b[i]) return (a[i] || 0) > b[i];
  }
  return true;
}
/** true / false, or null when the version is unknown. */
function cliSupportsProgressive(root) {
  const v = cliVersion(root);
  return v ? versionAtLeast(v, '6.0.23') : null;
}

/** Change one serialization setting in a prepared workspace's sitecore.json. */
function setWorkspaceSerialization(ws, key, value) {
  const f = path.join(ws.dir || ws, 'sitecore.json');
  const j = JSON.parse(fs.readFileSync(f, 'utf8'));
  j.serialization = { ...(j.serialization || {}), [key]: value };
  fs.writeFileSync(f, JSON.stringify(j, null, 2));
}
function workspaceSerialization(ws, key) {
  try {
    return (JSON.parse(fs.readFileSync(path.join(ws.dir || ws, 'sitecore.json'), 'utf8')).serialization || {})[key];
  } catch {
    return undefined;
  }
}

function assertSafeTargets(project, sourceName, targetName, { allowRemoteTarget = false } = {}) {
  if (!sourceName || !targetName) throw new Error('Choose both a source (cloud) and a target (local) environment.');
  if (sourceName.toLowerCase() === targetName.toLowerCase())
    throw new Error('Source and target must be different environments.');
  const target = resolveEndpoint(project.userJson, targetName);
  const source = resolveEndpoint(project.userJson, sourceName);
  if (!source || !source.host) throw new Error(`Source endpoint "${sourceName}" not found in .sitecore/user.json.`);
  if (isLoginEndpoint(source.name, getEndpoint(project.userJson, sourceName)))
    throw new Error(`"${sourceName}" is the Sitecore Cloud login endpoint, not an environment.`);
  if (!target || !target.host) throw new Error(`Target endpoint "${targetName}" not found in .sitecore/user.json.`);
  if (!allowRemoteTarget && !isLocalHost(target.host)) {
    throw new Error(
      `Target "${targetName}" (${target.host}) is not a local CM. DevSync only pushes to localhost or *.localhost hosts.`,
    );
  }
  return { source, target };
}

/**
 * Run a CLI command in the workspace and stream output lines. If dotnet reports that the local
 * tool isn't restored (first run in a new workspace), run "dotnet tool restore" once and retry.
 */
async function runCli(args, opts = {}) {
  const seen = [];
  const onLine = opts.onLine || (() => {});
  try {
    return await runCliOnce(args, {
      ...opts,
      onLine: (l, k) => {
        seen.push(l);
        onLine(l, k);
      },
    });
  } catch (e) {
    if (
      e.cancelled ||
      e.idle ||
      args[0] !== 'sitecore' ||
      !/dotnet tool restore|is not restored|Could not execute because the specified command or file was not found/i.test(
        seen.join('\n'),
      )
    )
      throw e;
    onLine(
      'The Sitecore CLI is not restored in the DevSync workspace yet. Running "dotnet tool restore" once…',
      'info',
    );
    await runCliOnce(['tool', 'restore'], opts);
    return runCliOnce(args, opts);
  }
}

/** Kill a process and everything it started. On Windows dotnet runs the CLI as a child process, so kill the tree. */
function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } catch {
      child.kill();
    }
  } else {
    try {
      child.kill('SIGTERM');
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      try {
        if (child.exitCode === null) child.kill('SIGKILL');
      } catch {
        /* gone */
      }
    }, 3000).unref();
  }
}

/*
 * Silence watchdog. A CLI run that prints nothing for idleMs is checked, not killed blindly:
 * with a `probe` ({ label, check: async () => boolean }) DevSync asks whether the other side
 * (the local CM for a push, the cloud for a pull) still answers. If it does, the run keeps going
 * (large media items can take a while), up to maxIdleMs of total silence. If it doesn't, the run
 * stops at once with the reason.
 */
const CLI_MAX_IDLE_MS = Number(process.env.DEVSYNC_CLI_MAX_IDLE_MS) || 45 * 60 * 1000;

function runCliOnce(
  args,
  {
    cwd,
    dotnet = process.env.DEVSYNC_DOTNET || 'dotnet',
    onLine = () => {},
    signal,
    idleMs = CLI_IDLE_MS,
    maxIdleMs = CLI_MAX_IDLE_MS,
    probe = null,
  } = {},
) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new CancelledError());
    onLine(`> ${dotnet} ${args.join(' ')}`, 'cmd');
    // No keyboard input: a CLI prompt (e.g. an interactive login) gets end-of-input and fails
    // straight away instead of waiting forever. A shell is only needed for .cmd/.bat wrappers.
    const child = spawn(dotnet, args, {
      cwd,
      shell: /\.(cmd|bat)$/i.test(dotnet),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1' },
    });
    let settled = false;
    let stop = null; // the error to report once the process is gone
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearInterval(watch);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(v);
    };
    let lastOutput = Date.now();
    let silentSince = Date.now();
    let probing = false;
    const name = `"${args.slice(0, 3).join(' ')}"`;
    const mins = (ms) => Math.max(1, Math.round(ms / 60000));
    const stopWith = (message) => {
      const err = new Error(message);
      err.idle = true;
      stop = err;
      killTree(child);
      setTimeout(() => finish(reject, err), 5000).unref(); // in case "close" never comes
    };
    const watch = setInterval(
      async () => {
        if (probing || settled || stop || Date.now() - lastOutput < idleMs) return;
        const silent = Date.now() - silentSince;
        if (probe && silent < maxIdleMs) {
          probing = true;
          let alive = false;
          try {
            alive = await probe.check();
          } catch {
            alive = false;
          }
          probing = false;
          if (settled || stop) return;
          if (alive) {
            lastOutput = Date.now(); // keep waiting, and check again after another idle period
            onLine(
              `DevSync: no output from ${name} for ${mins(silent)} minute(s), but ${probe.label} still answers, so it is still working. Waiting (stops after ${mins(maxIdleMs)} minutes of silence).`,
              'info',
            );
            return;
          }
          return stopWith(
            `${probe.label[0].toUpperCase()}${probe.label.slice(1)} stopped answering while ${name} was running (no output for ${mins(silent)} minute(s)), so it was stopped.${/local CM/.test(probe.label) ? ' Check that Docker and your containers are still running (./up.ps1), then sync again.' : ` Check your internet connection or VPN, and that your Sitecore CLI login is still valid (${loginCommand(cwd)}).`}`,
          );
        }
        return stopWith(
          `${name} printed nothing for ${mins(silent)} minute(s) and was stopped. Check that the local CM and the cloud environment are reachable, and that your Sitecore CLI login is still valid (${loginCommand(cwd)}).`,
        );
      },
      Math.min(5000, idleMs),
    );
    const onAbort = () => {
      stop = new CancelledError();
      killTree(child);
      setTimeout(() => finish(reject, stop), 5000).unref();
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const pipe = (stream, kind) => {
      let buf = '';
      stream.on('data', (d) => {
        lastOutput = Date.now();
        silentSince = lastOutput;
        buf += d.toString();
        const parts = buf.split(/\r?\n/);
        buf = parts.pop();
        parts.forEach((l) => l.trim() && onLine(l, kind));
      });
      stream.on('end', () => buf.trim() && onLine(buf, kind));
    };
    pipe(child.stdout, 'out');
    pipe(child.stderr, 'err');
    child.on('error', (e) =>
      finish(
        reject,
        stop ||
          new Error(
            `Could not start "${dotnet}": ${e.message}. Is the .NET SDK installed and the Sitecore CLI restored (dotnet tool restore)?`,
          ),
      ),
    );
    child.on('close', (code) => {
      if (stop) return finish(reject, stop);
      if (code === 0) return finish(resolve);
      finish(reject, new Error(`"${args.slice(0, 3).join(' ')}" exited with code ${code}`));
    });
  });
}

/**
 * The CLI may refresh tokens while it runs in the workspace. Copy refreshed token fields
 * back to the project's user.json so the developer's own CLI session keeps working
 * (refresh tokens can rotate). Only token fields change, and a backup is kept.
 */
function syncTokensBack(project, ws) {
  const wsUser = path.join(ws.dir, '.sitecore', 'user.json');
  if (!project.hasUserJson || !fs.existsSync(wsUser)) return false;
  const original = JSON.parse(fs.readFileSync(project.userJsonPath, 'utf8').replace(/^\uFEFF/, ''));
  const updated = JSON.parse(fs.readFileSync(wsUser, 'utf8').replace(/^\uFEFF/, ''));
  let changed = false;
  for (const [name, ep] of Object.entries(updated.endpoints || {})) {
    const target = original.endpoints && original.endpoints[name];
    if (!target) continue;
    for (const [k, v] of Object.entries(ep)) {
      if (TOKEN_KEY.test(k) && JSON.stringify(target[k]) !== JSON.stringify(v)) {
        target[k] = v;
        changed = true;
      }
    }
  }
  if (changed) {
    fs.copyFileSync(project.userJsonPath, path.join(ws.base, 'user.json.bak')); // in the app-data folder
    fs.writeFileSync(project.userJsonPath, JSON.stringify(original, null, 2));
  }
  return changed;
}

/**
 * Before each CLI run, copy the latest token fields from the project's user.json into the
 * workspace copy. Several workspaces run one after another, and refresh tokens can rotate,
 * so a stale copy would make the next run fail to log in.
 */
function pushTokensInto(project, ws) {
  const wsUser = path.join(ws.dir, '.sitecore', 'user.json');
  if (!project.hasUserJson || !fs.existsSync(wsUser)) return false;
  const latest = JSON.parse(fs.readFileSync(project.userJsonPath, 'utf8').replace(/^\uFEFF/, ''));
  const copy = JSON.parse(fs.readFileSync(wsUser, 'utf8').replace(/^\uFEFF/, ''));
  let changed = false;
  for (const [name, ep] of Object.entries(latest.endpoints || {})) {
    const target = copy.endpoints && copy.endpoints[name];
    if (!target) continue;
    for (const [k, v] of Object.entries(ep)) {
      if (TOKEN_KEY.test(k) && JSON.stringify(target[k]) !== JSON.stringify(v)) {
        target[k] = v;
        changed = true;
      }
    }
  }
  if (changed) fs.writeFileSync(wsUser, JSON.stringify(copy, null, 2));
  return changed;
}

function countYaml(dir) {
  let n = 0;
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.name.endsWith('.yml')) n++;
    }
  };
  walk(dir);
  return n;
}

module.exports = {
  killTree,
  runCliOnce,
  prepareWorkspace,
  assertSafeTargets,
  runCli,
  syncTokensBack,
  pushTokensInto,
  countYaml,
  NAMESPACE,
  getPref,
  setPref,
  cliVersion,
  cliSupportsProgressive,
  setWorkspaceSerialization,
  workspaceSerialization,
  versionAtLeast,
};
