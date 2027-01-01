'use strict';

/*
 * DevSync as an MCP server, so an AI agent in VS Code (Copilot agent mode), Cursor or Claude can
 * check the setup, browse the cloud content tree, preview a plan and sync items to the local CM:
 * "sync the Roadster GT page and its datasources to my local CM".
 *
 * Same engine and the same safety rules as the app:
 *   - read-only against the cloud; the only writes go to a LOCAL CM (localhost / *.localhost);
 *   - copying into a cloud environment is deliberately NOT exposed to agents;
 *   - conflicts are skipped (local items kept) unless the caller asks for "replace";
 *   - one sync at a time.
 */
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const { loadProject } = require('../core/project');
const { listProfiles } = require('../core/profiles');
const { createSourceClient, createLocalClient, planSync, executeSync } = require('../core/sync');
const { runHealthCheck, formatChecks } = require('../core/doctor');
const { loadLastReport } = require('../core/report');
const { preflightLocal, preflightError } = require('../core/preflight');

const VERSION = '0.25.4';
const SCOPE = z.enum(['SingleItem', 'ItemAndChildren', 'ItemAndDescendants']);
const ITEMS = z
  .array(
    z.object({
      path: z.string().describe('Sitecore item path, e.g. /sitecore/content/Acme/Home/Products'),
      scope: SCOPE.optional().describe('SingleItem, ItemAndChildren or ItemAndDescendants (default)'),
    }),
  )
  .min(1)
  .max(50);

function text(t, structured) {
  const r = { content: [{ type: 'text', text: t }] };
  if (structured) r.structuredContent = structured;
  return r;
}
function failure(e) {
  return { isError: true, content: [{ type: 'text', text: e && e.message ? e.message : String(e) }] };
}

/**
 * opts: projectRoot, fetchLocal (trusts the local dev certificate), fetchImpl, dotnet,
 *       auth ({ mode:'automation', clientId, clientSecret } or { mode:'cli' }), factories (tests).
 */
function createDevSyncMcpServer({
  projectRoot,
  fetchLocal = fetch,
  fetchImpl = fetch,
  dotnet,
  auth = { mode: 'cli' },
  factories = {},
} = {}) {
  const make = {
    source: factories.createSourceClient || createSourceClient,
    local: factories.createLocalClient || createLocalClient,
    plan: factories.planSync || planSync,
    sync: factories.executeSync || executeSync,
    doctor: factories.runHealthCheck || runHealthCheck,
    preflight: factories.preflightLocal || preflightLocal,
  };
  const server = new McpServer(
    { name: 'devsync', version: VERSION },
    {
      instructions:
        "DevSync syncs SitecoreAI cloud content to the developer's local Docker CM with Sitecore CLI serialization, including the templates, renderings, datasources, media and parent folders the items need. Use devsync_status first to see the project, environments and profiles. Use devsync_browse to find item paths, devsync_preview to show what a sync would bring, and devsync_sync_to_local to run it. If something fails, run devsync_check_setup. It never writes to cloud environments.",
    },
  );
  let running = false;

  const project = () => {
    if (!projectRoot)
      throw new Error('No Sitecore project. Start the server with --project <folder containing sitecore.json>.');
    return loadProject(projectRoot);
  };
  const pickSource = (p, name) => {
    const cloud = p.endpoints.filter((e) => e.kind === 'cloud');
    const ep = name ? cloud.find((e) => e.name.toLowerCase() === String(name).toLowerCase()) : cloud[0];
    if (!ep)
      throw new Error(
        name
          ? `"${name}" is not a connected cloud environment. Available: ${cloud.map((e) => e.name).join(', ') || 'none'}.`
          : 'No cloud environment is connected in .sitecore/user.json. Connect one in DevSync first.',
      );
    return ep.name;
  };
  const pickTarget = (p, name) => {
    const local = p.endpoints.filter((e) => e.kind === 'local');
    const ep = name ? local.find((e) => e.name.toLowerCase() === String(name).toLowerCase()) : local[0];
    if (!ep)
      throw new Error(
        name
          ? `"${name}" is not a local CM endpoint. DevSync's MCP tools only write to a local CM. Local endpoints: ${local.map((e) => e.name).join(', ') || 'none'}.`
          : 'No local CM endpoint in .sitecore/user.json.',
      );
    return ep.name;
  };
  async function profileFor(p, client, { items, source, target, includeMedia = false, name = 'MCP sync' }) {
    const resolved = await client.resolvePaths(items.map((i) => i.path));
    const missing = items.filter((i) => !resolved.get(i.path));
    if (missing.length)
      throw new Error(
        `Not found in ${source}: ${missing.map((i) => i.path).join(', ')}. Use devsync_browse to find the right path.`,
      );
    return {
      name,
      source,
      target,
      language: 'en',
      selections: items.map((i) => {
        const r = resolved.get(i.path);
        return { id: r.id, path: r.path, name: r.path.split('/').pop(), scope: i.scope || 'ItemAndDescendants' };
      }),
      dependencies: { media: !!includeMedia },
      pushMode: 'safe',
      includeAncestors: true,
      onConflict: 'skip',
      mask: { enabled: false },
    };
  }
  const summarizePlan = (planned) => {
    const s = planned.plan.summary || {};
    const lines = planned.plan.includes
      .slice(0, 60)
      .map(
        (i) =>
          `- [${i.kind}] ${i.path} (${i.scope}${i.allowedPushOperations === 'CreateOnly' ? ', only if missing' : ''})`,
      );
    if (planned.plan.includes.length > 60) lines.push(`- …and ${planned.plan.includes.length - 60} more`);
    return `${planned.plan.includes.length} include(s): ${Object.entries(s)
      .filter(([k]) => k !== 'total')
      .map(([k, v]) => `${v} ${k}`)
      .join(', ')}. ${planned.alreadyLocal || 0} already on the local CM.\n${lines.join('\n')}`;
  };
  const summarizeReport = (rep) => {
    if (!rep) return 'No sync has run for this project yet.';
    const c = rep.counts || {};
    const needs = (rep.issues || []).filter((i) => i.severity !== 'info');
    const head =
      rep.kind === 'copy'
        ? `${rep.status} · ${rep.source} → ${rep.target} (cloud copy) · ${c.imported || 0} imported`
        : `${rep.status} · ${rep.source} → ${rep.target} · ${c.pulledFiles || 0} item file(s) · ${c.alreadyLocal || 0} already local · ${c.skippedItems || 0} skipped`;
    return [
      `${head} · ${rep.at}`,
      ...(needs.length
        ? [
            'Needs attention:',
            ...needs
              .slice(0, 20)
              .map((i) => `- ${i.type}: ${i.path || ''} ${i.detail}${i.fix ? ` Fix: ${i.fix}` : ''}`),
          ]
        : ['Nothing needs attention.']),
    ].join('\n');
  };

  server.registerTool(
    'devsync_status',
    {
      title: 'DevSync status',
      description:
        'The Sitecore project DevSync works on: its cloud environments, local CM endpoints, saved sync profiles and the last sync result.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const p = project();
        const eps = p.endpoints
          .filter((e) => e.kind !== 'login')
          .map((e) => ({ name: e.name, kind: e.kind, host: e.host }));
        const profiles = listProfiles(p.root).map((x) => ({
          name: x.name,
          source: x.source,
          target: x.target,
          items: (x.selections || []).map((s) => s.path),
        }));
        const t = [
          `Project: ${p.root}`,
          'Environments:',
          ...eps.map((e) => `- ${e.name} (${e.kind === 'local' ? 'local CM' : 'cloud'}) ${e.host}`),
          `Profiles: ${profiles.length ? profiles.map((x) => `${x.name} (${x.source} → ${x.target})`).join('; ') : 'none'}`,
          `Last sync: ${summarizeReport(loadLastReport(p.root))}`,
        ].join('\n');
        return text(t, { project: p.root, endpoints: eps, profiles });
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    'devsync_check_setup',
    {
      title: 'Check DevSync setup',
      description:
        'Checks everything a sync needs: the Sitecore CLI and its plugins, the cloud login, Docker and the CM container, the local CM (HTTPS certificate and Authoring API) and the age of the local CM base image. Each problem comes with a fix.',
      inputSchema: { target: z.string().optional().describe('Local CM endpoint name (default: the first one)') },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ target }) => {
      try {
        const p = project();
        const tgt = pickTarget(p, target);
        const r = await make.doctor({
          project: p,
          target: tgt,
          dotnet,
          fetchLocal,
          fetchImpl,
          localClient: make.local(p, tgt, { fetchImpl: fetchLocal }),
        });
        return text(formatChecks(r), { healthy: r.healthy, checks: r.checks });
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    'devsync_browse',
    {
      title: 'Browse cloud content',
      description:
        'Lists an item and its children in a cloud environment, to find the paths to sync. Start at /sitecore/content.',
      inputSchema: {
        path: z.string().default('/sitecore/content').describe('Item path to open'),
        source: z.string().optional().describe('Cloud environment name (default: the first connected one)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ path, source }) => {
      try {
        const p = project();
        const src = pickSource(p, source);
        const node = await make.source(p, src, auth, { fetchImpl }).getItemWithChildren({ path });
        if (!node) return failure(new Error(`${path} was not found in ${src}.`));
        const kids = node.children || [];
        return text(
          [
            `${node.path} (${node.template || 'item'}) in ${src}`,
            ...kids.map((c) => `- ${c.path}${c.hasChildren ? ' …' : ''} (${c.template || 'item'})`),
            kids.length ? '' : '(no children)',
          ].join('\n'),
          {
            path: node.path,
            id: node.id,
            children: kids.map((c) => ({ path: c.path, id: c.id, template: c.template, hasChildren: !!c.hasChildren })),
          },
        );
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    'devsync_preview',
    {
      title: 'Preview a sync',
      description:
        'Shows what syncing these items would bring to the local CM: the items plus their templates, renderings, datasources, media and parent folders. Changes nothing.',
      inputSchema: {
        items: ITEMS,
        source: z.string().optional(),
        target: z.string().optional(),
        includeMedia: z
          .boolean()
          .default(false)
          .describe('Also bring the images and files the items use (off by default, like in the app)'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ items, source, target, includeMedia }) => {
      try {
        const p = project();
        const src = pickSource(p, source);
        const tgt = pickTarget(p, target);
        const client = make.source(p, src, auth, { fetchImpl });
        const profile = await profileFor(p, client, { items, source: src, target: tgt, includeMedia });
        const planned = await make.plan(client, profile, {
          projectRoot: p.root,
          localClient: make.local(p, tgt, { fetchImpl: fetchLocal }),
        });
        return text(summarizePlan(planned), { includes: planned.plan.includes.length, summary: planned.plan.summary });
      } catch (e) {
        return failure(e);
      }
    },
  );

  server.registerTool(
    'devsync_sync_to_local',
    {
      title: 'Sync to the local CM',
      description:
        'Pulls the items (and everything they need) from a cloud environment and pushes them into the LOCAL CM. Never writes to the cloud. Local items at the same path with a different ID are kept unless onConflict is "replace" (then they go to the local Recycle Bin first). Can take several minutes.',
      inputSchema: {
        items: ITEMS,
        source: z.string().optional(),
        target: z.string().optional().describe('Local CM endpoint (default: the first one)'),
        includeMedia: z.boolean().default(false),
        onConflict: z.enum(['skip', 'replace']).default('skip'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ items, source, target, includeMedia, onConflict }) => {
      if (running) return failure(new Error('A sync is already running. Wait for it to finish.'));
      running = true;
      const log = [];
      try {
        const p = project();
        const src = pickSource(p, source);
        const tgt = pickTarget(p, target);
        const problems = await make.preflight({ project: p, target: tgt, fetchLocal });
        if (problems.length) throw preflightError(problems); // e.g. Docker stopped: say so before pulling
        const client = make.source(p, src, auth, { fetchImpl });
        const localClient = make.local(p, tgt, { fetchImpl: fetchLocal });
        const profile = await profileFor(p, client, { items, source: src, target: tgt, includeMedia });
        const planned = await make.plan(client, profile, { projectRoot: p.root, localClient, log: (m) => log.push(m) });
        const r = await make.sync(p, profile, planned, {
          client,
          localClient,
          dotnet,
          onConflict,
          fetchLocal,
          onEvent: (e) => {
            if (e.type === 'log' && e.level !== 'cmd') log.push(e.message);
          },
        });
        return text(`Done: ${r.pulled} item file(s) synced from ${src} to ${tgt}.\n${summarizeReport(r.report)}`, {
          pulled: r.pulled,
          status: r.report && r.report.status,
        });
      } catch (e) {
        const tail = log.slice(-15).join('\n');
        return failure(
          new Error(
            `${e.message}${e.report ? `\n${summarizeReport(e.report)}` : ''}${tail ? `\nLast log lines:\n${tail}` : ''}\nRun devsync_check_setup if this looks like a setup problem.`,
          ),
        );
      } finally {
        running = false;
      }
    },
  );

  server.registerTool(
    'devsync_last_report',
    {
      title: 'Last sync report',
      description:
        'The result of the last sync or copy: status, counts and every item that needs attention, with how to fix it.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () => {
      try {
        return text(summarizeReport(loadLastReport(project().root)));
      } catch (e) {
        return failure(e);
      }
    },
  );

  return server;
}

module.exports = { createDevSyncMcpServer, VERSION };
