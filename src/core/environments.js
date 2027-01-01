'use strict';

const { runCli } = require('./workspace');

/**
 * Discover and connect SitecoreAI environments with the official Sitecore CLI commands:
 *   dotnet sitecore cloud project list --json
 *   dotnet sitecore cloud environment list --project-id <id> --json
 *   dotnet sitecore cloud environment connect --environment-id <id>
 * "connect" writes a standard endpoint into .sitecore/user.json, exactly as a developer
 * would by hand. DevSync connects without --allow-write, so the endpoint stays read-only.
 *
 * Newer Sitecore CLI releases dropped the "cloud" keyword ("dotnet sitecore project list",
 * "dotnet sitecore login"). Both forms are supported: DevSync tries the form that worked last
 * for the project (the "cloud" form first), and switches when the CLI says the command is
 * unknown. The form in use also drives every "run … login" hint DevSync shows.
 */
const { cloudArgs, rememberForm, knownForm, loginCommand } = require('./cliForm');

const UNKNOWN_COMMAND =
  /Unrecognized command or argument|is not a (valid|recognized) command|Required command was not provided|Unknown command/i;

async function captureCli(args, { cwd, dotnet, onLine = () => {} }) {
  const lines = [];
  const all = [];
  try {
    await runCli(args, {
      cwd,
      dotnet,
      idleMs: 120000,
      onLine: (l, kind) => {
        all.push(l);
        if (kind === 'out') lines.push(l);
        onLine(l, kind);
      },
    });
  } catch (e) {
    const text = all.join('\n');
    if (/NotAuthenticated|refresh token was (corrupted|expired)|re-login|not logged in/i.test(text)) {
      const err = new Error(
        `Your Sitecore CLI login has expired. Run "${loginCommand(cwd)}" in the project folder, then try again.`,
      );
      err.code = 'LOGIN_EXPIRED';
      throw err;
    }
    if (UNKNOWN_COMMAND.test(text)) e.unknownCommand = true;
    throw e;
  }
  return lines.join('\n');
}

/** Run a SitecoreAI ("cloud") command in whichever form this CLI understands. */
async function runCloud(root, rest, opts = {}) {
  const known = knownForm(root);
  const order = known === 'plain' ? ['plain', 'cloud'] : ['cloud', 'plain'];
  for (let i = 0; i < order.length; i++) {
    try {
      const out = await captureCli(cloudArgs(order[i], rest), { cwd: root, ...opts });
      rememberForm(root, order[i]);
      return out;
    } catch (e) {
      if (e.unknownCommand && i === 0) continue;
      if (e.unknownCommand)
        throw new Error(
          'The Sitecore CLI in this project doesn\'t know the SitecoreAI commands (tried with and without "cloud"). Run "dotnet tool restore", and check that the XM Cloud plugin is installed ("dotnet sitecore plugin list").',
        );
      throw e;
    }
  }
  return '';
}

/**
 * Find out which form this project's CLI uses without changing anything ("… cloud --help").
 * Cached per project; returns 'cloud' or 'plain'.
 */
async function detectCloudForm(root, opts = {}) {
  if (knownForm(root)) return knownForm(root);
  try {
    await captureCli(['sitecore', 'cloud', '--help'], { cwd: root, ...opts });
    rememberForm(root, 'cloud');
  } catch (e) {
    if (!e.unknownCommand) return null; // dotnet or the CLI itself failed: decide later
    rememberForm(root, 'plain');
  }
  return knownForm(root);
}

/** Pull the first JSON array/object out of CLI output (it may print banners first). */
function parseJsonOutput(text) {
  const start = text.search(/[[{]/);
  if (start < 0)
    throw new Error(
      `The Sitecore CLI did not return JSON. Is the XM Cloud plugin installed and are you logged in ("${loginCommand()}")?`,
    );
  for (let end = text.length; end > start; end--) {
    const ch = text[end - 1];
    if (ch !== ']' && ch !== '}') continue;
    try {
      return JSON.parse(text.slice(start, end));
    } catch {
      /* keep shrinking */
    }
  }
  throw new Error('Could not parse JSON from the Sitecore CLI output.');
}

/** Case-insensitive pick of the first present key. */
function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return undefined;
  const map = Object.fromEntries(Object.keys(obj).map((k) => [k.toLowerCase(), obj[k]]));
  for (const k of keys) if (map[k.toLowerCase()] != null && map[k.toLowerCase()] !== '') return map[k.toLowerCase()];
  return undefined;
}

function asArray(json) {
  if (Array.isArray(json)) return json;
  for (const k of ['items', 'data', 'results', 'projects', 'environments', 'value']) {
    const v = pick(json, [k]);
    if (Array.isArray(v)) return v;
  }
  return [];
}

async function listProjects(projectRoot, opts = {}) {
  const out = await runCloud(projectRoot, ['project', 'list', '--json'], opts);
  return asArray(parseJsonOutput(out))
    .map((p) => ({
      id: pick(p, ['id', 'projectId']),
      name: pick(p, ['name', 'projectName']) || pick(p, ['id']),
    }))
    .filter((p) => p.id);
}

async function listEnvironments(projectRoot, projectId, opts = {}) {
  if (!/^[\w-]+$/.test(String(projectId))) throw new Error('Invalid project ID.');
  const out = await runCloud(projectRoot, ['environment', 'list', '--project-id', projectId, '--json'], opts);
  return asArray(parseJsonOutput(out))
    .map((e) => ({
      id: pick(e, ['id', 'environmentId']),
      name: pick(e, ['name', 'environmentName']) || pick(e, ['id']),
      host: pick(e, ['host', 'cmHost', 'hostName', 'environmentHost', 'url']) || '',
      isProd: !!pick(e, ['prod', 'isProd', 'isProduction', 'production']),
    }))
    .filter((e) => e.id);
}

async function connectEnvironment(projectRoot, environmentId, opts = {}) {
  if (!/^[\w-]+$/.test(String(environmentId))) throw new Error('Invalid environment ID.');
  await runCloud(projectRoot, ['environment', 'connect', '--environment-id', environmentId], opts);
}

module.exports = {
  listProjects,
  listEnvironments,
  connectEnvironment,
  parseJsonOutput,
  loginCommand,
  detectCloudForm,
  runCloud,
};
