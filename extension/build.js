'use strict';
// Bundles the extension and the shared DevSync engine + host (../src) into dist/extension.js, and
// copies the desktop UI (../src/renderer) plus the webview bridge into dist/ui.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');
const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

function copyUi() {
  const out = path.join(__dirname, 'dist', 'ui');
  fs.mkdirSync(out, { recursive: true });
  const renderer = path.join(__dirname, '..', 'src', 'renderer');
  for (const f of ['index.html', 'app.js', 'styles.css']) fs.copyFileSync(path.join(renderer, f), path.join(out, f));
  for (const f of ['bridge.js', 'vscode-theme.css'])
    fs.copyFileSync(path.join(__dirname, 'webview', f), path.join(out, f));
  fs.copyFileSync(path.join(__dirname, 'media', 'icon.png'), path.join(out, 'icon.png'));
}

const options = {
  entryPoints: ['src/extension.js'],
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

// The DevSync MCP server (../bin/devsync-mcp.js) as a second bundle, so VS Code can start it for
// Copilot agent mode, and other AI tools can run it with Node from the installed extension.
const mcpOptions = {
  ...options,
  entryPoints: [path.join(__dirname, '..', 'bin', 'devsync-mcp.js')],
  outfile: 'dist/mcp.js',
  external: [],
  nodePaths: [path.join(__dirname, 'node_modules'), path.join(__dirname, '..', 'node_modules')],
};

(async () => {
  copyUi();
  if (watch) {
    for (const o of [options, mcpOptions]) {
      const ctx = await esbuild.context(o);
      await ctx.watch();
    }
  } else await Promise.all([esbuild.build(options), esbuild.build(mcpOptions)]);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
