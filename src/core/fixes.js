'use strict';

/*
 * "Fix" buttons for Check setup and the Sync card's problem banner. Each fix runs the same
 * commands the fix text names, in the project folder, streams their output to the log, and waits
 * until the thing it fixed actually works (Docker answers, the CM is healthy) before returning.
 *
 *   cli-restore      dotnet tool restore
 *   cli-update       dotnet tool update sitecore.cli + dotnet sitecore plugin init --overwrite  (asks first)
 *   plugins-install  dotnet sitecore plugin init --overwrite
 *   docker-start     start Docker Desktop (Windows containers) and wait until Docker answers
 *   cert-trust       mkcert -install
 *   local-connect    dotnet sitecore connect … -n <local>
 *   cm-logs          docker compose logs --tail 200 cm  (into the log)
 *
 * Every program goes through an injectable `spawn`-like runner, so this is testable without
 * Docker or dotnet. Nothing here writes to a cloud environment.
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { killTree } = require('./workspace');

const FIXES = {
  'cli-restore': { label: 'Restore CLI' },
  'cli-update': {
    label: 'Update CLI',
    confirm:
      'Updates the Sitecore CLI in .config/dotnet-tools.json and the plugins in sitecore.json. Commit those files so your team gets the same version.',
  },
  'plugins-install': { label: 'Install plugins' },
  'docker-start': { label: 'Start Docker' },
  'cert-trust': { label: 'Trust certificate' },
  'local-connect': { label: 'Connect local CM' },
  'cm-logs': { label: 'Show CM log' },
  login: { label: 'Log in' }, // handled by the UI (DevSync's login flow)
  'login-org': { label: 'Log in again' },
};
const action = (id) =>
  FIXES[id] ? { id, label: FIXES[id].label, ...(FIXES[id].confirm ? { confirm: FIXES[id].confirm } : {}) } : null;

/** Run a program, stream its lines, resolve with { code }. Rejects only if it can't start. */
function runProgram(cmd, args, { cwd, onLine = () => {}, timeoutMs = 10 * 60 * 1000, signal, detached = false } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        windowsHide: true,
        detached,
        stdio: detached ? 'ignore' : ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (e) {
      reject(e);
      return;
    }
    if (detached) {
      child.on('error', reject);
      child.unref();
      setTimeout(() => resolve({ code: 0 }), 300);
      return;
    }
    const t = setTimeout(() => {
      killTree(child);
    }, timeoutMs);
    const onAbort = () => killTree(child);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const split = (kind) => {
      let buf = '';
      return (d) => {
        buf += d;
        const lines = buf.split(/\r?\n/);
        buf = lines.pop();
        for (const l of lines) if (l.trim()) onLine(l, kind);
      };
    };
    child.stdout.on('data', split('out'));
    child.stderr.on('data', split('err'));
    child.on('error', (e) => {
      clearTimeout(t);
      reject(e);
    });
    child.on('close', (code) => {
      clearTimeout(t);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({ code: code === null ? 1 : code });
    });
  });
}

/** The line in Docker's output that says what went wrong, rephrased when it's a known case. */
function dockerReasonFrom(lines) {
  const t = lines.join('\n');
  const portLine = lines.find((l) =>
    /ports are not available|address already in use|port is already allocated|Only one usage of each socket address/i.test(
      l,
    ),
  );
  if (portLine) {
    const m = /(?:0\.0\.0\.0|127\.0\.0\.1|\[::\]|\blocalhost)?:(\d{2,5})\b/.exec(portLine);
    const p = m ? m[1] : null;
    return `Port ${p || '443'} is in use${!p || p === '443' || p === '80' ? ' (often IIS: run "iisreset /stop")' : ''}. Free it, then try again.`;
  }
  if (
    /no matching manifest|image operating system "windows" cannot be used on this platform|not supported on this platform/i.test(
      t,
    )
  )
    return 'Docker is set to Linux containers. Switch it to Windows containers (Docker tray menu), then try again.';
  if (/(unauthorized|denied|authentication required)[^\n]*scr\.sitecore\.com/i.test(t))
    return "Sitecore's image registry refused the download. Check your connection or proxy, then try again.";
  if (/no space left on device|There is not enough space on the disk/i.test(t))
    return 'The disk is full. Run "docker system prune" to free space, then try again.';
  if (/variable is not set|required variable .* is missing|invalid interpolation format/i.test(t))
    return "Your .env file is missing a value. Run your project's init.ps1 once, then try again.";
  return '';
}
function keyLine(lines) {
  const l = [...lines].reverse().find((x) => /error|failed|denied|cannot|unable|unhealthy/i.test(x));
  return l
    ? l
        .replace(/^.*?(Error response from daemon:|ERROR:|Error:)\s*/i, '')
        .trim()
        .slice(0, 200)
    : '';
}

/** The folder with the project's compose file (root, local-containers/ or docker/), or null. */
function composeDir(root) {
  for (const d of ['', 'local-containers', 'docker']) {
    for (const f of ['docker-compose.yml', 'compose.yml', 'docker-compose.yaml', 'compose.yaml']) {
      if (fs.existsSync(path.join(root, d, f))) return path.join(root, d);
    }
  }
  return null;
}

const sleep = (ms, signal) =>
  new Promise((res, rej) => {
    const t = setTimeout(res, ms);
    if (signal)
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(t);
          rej(Object.assign(new Error('Cancelled'), { name: 'CancelledError', cancelled: true }));
        },
        { once: true },
      );
  });

/**
 * Run fix `id`. ctx: { root, dotnet, localHost, localName, fetchLocal, platform: process.platform,
 * env: process.env, run: runProgram, onLine, onProgress, signal, waitMs, pollMs }.
 * Resolves with { message } or throws an Error with a short message.
 */
async function runFix(id, ctx) {
  const { root, dotnet = 'dotnet', run = runProgram, onLine = () => {}, onProgress = () => {}, signal } = ctx;
  const pollMs = ctx.pollMs || 3000;
  // Runs a program; on failure the error names the line that says why (not just the exit code).
  const sh = async (cmd, args, opts = {}) => {
    onLine(`> ${cmd} ${args.join(' ')}`, 'cmd');
    const seen = [];
    const tee = (l, k) => {
      seen.push(l);
      if (seen.length > 400) seen.splice(0, 200);
      onLine(l, k);
    };
    let r;
    try {
      r = await run(cmd, args, { cwd: opts.cwd || root, onLine: tee, signal, timeoutMs: opts.timeoutMs });
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error(opts.missing || `"${cmd}" was not found.`);
      throw e;
    }
    r.lines = seen;
    if (r.code !== 0 && !opts.allowFail) {
      const why = dockerReasonFrom(seen) || keyLine(seen);
      const e = new Error(
        `${opts.failed || `"${cmd} ${args.slice(0, 3).join(' ')}" failed (exit ${r.code}).`}${why ? ` ${why}` : ' See the Log tab.'}`,
      );
      e.lines = seen;
      e.exitCode = r.code;
      throw e;
    }
    return r;
  };
  const dockerUp = async () =>
    (
      await run('docker', ['info', '--format', '{{.OSType}}'], {
        cwd: root,
        onLine: () => {},
        signal,
        timeoutMs: 20000,
      }).catch(() => ({ code: 1 }))
    ).code === 0;
  const waitFor = async (test, ms, what) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (await test()) return true;
      onProgress(what);
      await sleep(pollMs, signal);
    }
    return false;
  };
  switch (id) {
    case 'cli-restore':
      await sh(dotnet, ['tool', 'restore'], { missing: 'dotnet was not found. Install the .NET SDK.' });
      return { message: 'Sitecore CLI restored.' };
    case 'cli-update':
      await sh(dotnet, ['tool', 'update', 'sitecore.cli'], { missing: 'dotnet was not found. Install the .NET SDK.' });
      await sh(dotnet, ['sitecore', 'plugin', 'init', '--overwrite']);
      return { message: 'Sitecore CLI updated. Commit .config/dotnet-tools.json and sitecore.json.' };
    case 'plugins-install':
      await sh(dotnet, ['sitecore', 'plugin', 'init', '--overwrite']);
      return { message: 'CLI plugins installed.' };
    case 'docker-start': {
      if (!(await dockerUp())) {
        onProgress('Starting Docker Desktop…');
        const plat = ctx.platform || process.platform;
        const env = ctx.env || process.env;
        if (plat === 'win32') {
          const exe = path.join(env.ProgramFiles || 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe');
          await run(exe, [], { cwd: root, detached: true }).catch(() => {
            throw new Error('Docker Desktop was not found. Install it, then try again.');
          });
        } else if (plat === 'darwin') {
          await sh('open', ['-a', 'Docker'], { failed: 'Docker Desktop was not found. Install it, then try again.' });
        } else {
          throw new Error('Start Docker yourself, then check again.');
        }
        if (!(await waitFor(dockerUp, ctx.waitMs || 4 * 60 * 1000, 'Waiting for Docker…')))
          throw new Error('Docker did not start within 4 minutes. Open Docker Desktop and check it.');
      }
      // SitecoreAI local containers are Windows containers.
      if ((ctx.platform || process.platform) === 'win32') {
        let os = '';
        await run('docker', ['info', '--format', '{{.OSType}}'], {
          cwd: root,
          onLine: (l) => {
            os = l.trim();
          },
          signal,
          timeoutMs: 20000,
        }).catch(() => null);
        if (os === 'linux') {
          onProgress('Switching Docker to Windows containers…');
          const cli = path.join(
            (ctx.env || process.env).ProgramFiles || 'C:\\Program Files',
            'Docker',
            'Docker',
            'DockerCli.exe',
          );
          await sh(cli, ['-SwitchWindowsEngine'], {
            failed: 'Could not switch Docker to Windows containers. Do it from the Docker tray menu.',
          });
          await waitFor(dockerUp, ctx.waitMs || 2 * 60 * 1000, 'Waiting for Docker…');
        }
      }
      return { message: 'Docker is running. Start your containers with ./up.ps1.' };
    }
    case 'cert-trust':
      await sh('mkcert', ['-install'], {
        missing: "mkcert was not found. Run your project's init.ps1 (it installs mkcert), then try again.",
      });
      return { message: 'Certificate trusted. Restart DevSync if the warning stays.' };
    case 'local-connect': {
      const host = ctx.localHost || 'https://xmcloudcm.localhost';
      const name = ctx.localName || 'local';
      await sh(dotnet, ['sitecore', 'connect', '--ref', 'xmcloud', '--cm', host, '--allow-write', 'true', '-n', name]);
      return { message: `Local CM connected as "${name}".` };
    }
    case 'cm-logs': {
      const dir = composeDir(root);
      if (!dir) throw new Error('No docker-compose.yml found in the project.');
      await sh('docker', ['compose', 'logs', '--tail', '200', 'cm'], { cwd: dir, allowFail: true, timeoutMs: 60000 });
      return { message: 'The CM log is in the Log tab.' };
    }
    default:
      throw new Error(`Unknown fix: ${id}`);
  }
}

module.exports = { runFix, runProgram, composeDir, action, FIXES, dockerReasonFrom };
