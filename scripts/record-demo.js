'use strict';

/*
 * Records the README / Marketplace demo GIF from the app's demo mode (fake "Acme" content, no
 * real environment): connect, pick a site, tick pages, Sync to local, read the report.
 *
 *   npx electron scripts/record-demo.js            (Linux CI: xvfb-run -a npx electron …)
 *
 * Needs ffmpeg on the PATH. Writes docs/demo.gif and extension/media/demo.gif.
 */
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const W = 1280,
  H = 800,
  FPS = 12,
  OUT_W = 1000;
const root = path.join(__dirname, '..');
const frames = []; // { t, png }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: W,
    height: H,
    show: false,
    useContentSize: true,
    webPreferences: { offscreen: true, contextIsolation: true, sandbox: true },
  });
  win.webContents.setFrameRate(30);
  let recording = false;
  let t0 = 0;
  win.webContents.on('paint', (_e, _dirty, image) => {
    if (recording) frames.push({ t: Date.now() - t0, png: image.toPNG() });
  });
  await win.loadFile(path.join(root, 'src', 'renderer', 'index.html'));
  await wait(2000);
  const js = (code) => win.webContents.executeJavaScript(`(async () => { ${code} })()`);

  // A visible cursor that glides to each target and shows a click ring.
  await js(`
    document.getElementById('demoBadge').style.display = 'none';
    const st = document.createElement('style');
    st.textContent = '#__cur{position:fixed;left:640px;top:420px;width:22px;height:22px;z-index:99999;pointer-events:none;transition:left .7s cubic-bezier(.4,0,.2,1),top .7s cubic-bezier(.4,0,.2,1)}'
      + '#__ring{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid #4fb3a9;z-index:99998;pointer-events:none;opacity:0;transform:scale(.4)}'
      + '#__ring.go{animation:__r .45s ease-out}@keyframes __r{0%{opacity:.9;transform:scale(.4)}100%{opacity:0;transform:scale(1.4)}}';
    document.head.appendChild(st);
    const c = document.createElement('div'); c.id = '__cur';
    c.innerHTML = '<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2l14 8.5-6.2 1.3 3.6 6.9-2.6 1.3-3.6-6.9L3 17z" fill="#fff" stroke="#111" stroke-width="1.3" stroke-linejoin="round"/></svg>';
    document.body.appendChild(c);
    const r = document.createElement('div'); r.id = '__ring'; document.body.appendChild(r);
    window.__move = async (el) => { const b = el.getBoundingClientRect(); c.style.left = (b.left + b.width / 2 - 3) + 'px'; c.style.top = (b.top + b.height / 2 - 2) + 'px'; await new Promise((x) => setTimeout(x, 800)); };
    window.__click = async (el) => { await window.__move(el); const b = el.getBoundingClientRect(); r.style.left = (b.left + b.width / 2) + 'px'; r.style.top = (b.top + b.height / 2) + 'px'; r.classList.remove('go'); void r.offsetWidth; r.classList.add('go'); await new Promise((x) => setTimeout(x, 150)); el.click(); };
    window.__find = (sel, text) => [...document.querySelectorAll(sel)].find((e) => !text || e.textContent.trim().startsWith(text));
    window.__node = (name) => [...document.querySelectorAll('.node')].find((n) => n.querySelector('.node-name') && n.querySelector('.node-name').textContent === name);
    // Start from "not connected yet", so the clip shows the connection step.
    document.getElementById('tree').replaceChildren(); document.getElementById('sites').replaceChildren();
    document.getElementById('connStatus').textContent = '';
    return 1;`);
  await wait(300);

  recording = true;
  t0 = Date.now();
  await wait(700);
  // 1. Connect
  await js(`await __click(document.getElementById('connPill'));`);
  await wait(700);
  await js(`await __click(document.getElementById('connectBtn'));`);
  await wait(1400);
  // 2. Pick a site, open Home, tick two pages
  await js(`await __click(__find('#sites .chip', 'Acme Global'));`);
  await wait(900);
  await js(`await __click(__node('Home').querySelector('.twisty'));`);
  await wait(600);
  await js(`await __click(__node('Products').querySelector('input'));`);
  await wait(400);
  await js(`await __click(__node('Contact').querySelector('input'));`);
  await wait(900);
  // 3. Sync to local; answer the "local items don't match" choice; watch it finish
  await js(`await __click(document.getElementById('syncBtn'));`);
  await js(
    `document.getElementById('__cur').style.left = '1150px'; document.getElementById('__cur').style.top = '560px'; return 1;`,
  );
  let answered = false;
  for (let i = 0; i < 150; i++) {
    await wait(200);
    if (
      !answered &&
      (await js(
        `const b = [...document.querySelectorAll('dialog[open] button')].find((x) => /Replace local with cloud/.test(x.textContent)); return !!b`,
      ))
    ) {
      await wait(1500);
      await js(
        `await __click([...document.querySelectorAll('dialog[open] button')].find((x) => /Replace local with cloud/.test(x.textContent)));`,
      );
      answered = true;
      await js(
        `document.getElementById('__cur').style.left = '1150px'; document.getElementById('__cur').style.top = '560px'; return 1;`,
      );
    }
    if (await js(`return /items synced to/.test(document.getElementById('summary').textContent)`)) break;
  }
  await wait(1500);
  // 4. The report
  await js(`await __click(__find('#tabs button', 'Report'));`);
  await wait(3000);
  recording = false;

  // Constant frame rate: for each tick, the last frame painted before it.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devsync-demo-'));
  const end = frames.length ? frames[frames.length - 1].t : 0;
  let k = 0,
    i = 0;
  for (let t = 0; t <= end; t += 1000 / FPS) {
    while (i + 1 < frames.length && frames[i + 1].t <= t) i++;
    fs.writeFileSync(path.join(tmp, `f${String(k++).padStart(5, '0')}.png`), frames[i].png);
  }
  const gif = path.join(root, 'docs', 'demo.gif');
  fs.mkdirSync(path.dirname(gif), { recursive: true });
  const filters = `fps=${FPS},scale=${OUT_W}:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`;
  execFileSync('ffmpeg', [
    '-y',
    '-loglevel',
    'error',
    '-framerate',
    String(FPS),
    '-i',
    path.join(tmp, 'f%05d.png'),
    '-vf',
    filters,
    '-loop',
    '0',
    gif,
  ]);
  fs.mkdirSync(path.join(root, 'extension', 'media'), { recursive: true });
  fs.copyFileSync(gif, path.join(root, 'extension', 'media', 'demo.gif'));
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(
    `demo.gif: ${k} frames, ${(end / 1000).toFixed(1)} s, ${(fs.statSync(gif).size / 1048576).toFixed(2)} MB`,
  );
  app.quit();
});
