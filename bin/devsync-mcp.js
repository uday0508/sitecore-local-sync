#!/usr/bin/env node
'use strict';

/*
 * DevSync MCP server over stdio, for Copilot agent mode, Cursor, Claude and other MCP clients.
 *
 *   node bin/devsync-mcp.js --project "C:\Projects\acme-sitecoreai"
 *
 * The project is the folder with sitecore.json (default: DEVSYNC_PROJECT, then the current folder).
 * Auth: your "dotnet sitecore cloud login", or DEVSYNC_CLIENT_ID / DEVSYNC_CLIENT_SECRET.
 * Local CM certificate: trusted from the OS store or mkcert's rootCA.pem; DEVSYNC_LOCAL_CA adds a file.
 */
const fs = require('fs');
const path = require('path');

// stdout carries the MCP protocol. Anything else printed there would corrupt it.
console.log = console.error;
console.info = console.error;

const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { createDevSyncMcpServer } = require('../src/mcp/server');
const { createLocalFetch } = require('../src/core/localFetch');

function projectRoot(argv) {
  const i = argv.indexOf('--project');
  const given = i >= 0 ? argv[i + 1] : process.env.DEVSYNC_PROJECT;
  const dir = path.resolve(given || process.cwd());
  // Accept a sub-folder of the project too.
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'sitecore.json'))) return d;
    if (path.dirname(d) === d) return given ? dir : null;
  }
}

async function main() {
  const auth = process.env.DEVSYNC_CLIENT_ID
    ? { mode: 'automation', clientId: process.env.DEVSYNC_CLIENT_ID, clientSecret: process.env.DEVSYNC_CLIENT_SECRET }
    : { mode: 'cli' };
  const server = createDevSyncMcpServer({
    projectRoot: projectRoot(process.argv.slice(2)),
    fetchLocal: createLocalFetch({ getConfiguredCa: () => process.env.DEVSYNC_LOCAL_CA || '' }),
    dotnet: process.env.DEVSYNC_DOTNET || undefined,
    auth,
  });
  await server.connect(new StdioServerTransport());
}

main().catch((e) => {
  console.error(`DevSync MCP server: ${e.message}`);
  process.exit(1);
});
