#!/usr/bin/env node
// Mark a defect on any screenshot (PNG/JPEG): red rectangle, numbered badge, arrow and a note, on a COPY of the image.
//   node <server>/tools/annotate.js --in shot.png --out shot-marked.png --box x,y,w,h --note "What is wrong" (red, defect) or --ok x,y,w,h --note "What was verified" (green) [repeat]
// Coordinates are pixels of the image. Draws in a headless browser canvas (Playwright + installed Edge/Chrome).
// Both files must be inside the current (project) folder. The original is never changed.
const fs = require('node:fs');
const path = require('node:path');

const args = process.argv.slice(2);
const fail = (msg) => { console.log(JSON.stringify({ ok: false, error: msg })); process.exit(1); };
const opt = (n) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const here = path.resolve(process.cwd());
const inside = (f) => (path.resolve(f) + path.sep).toLowerCase().startsWith(here.toLowerCase() + path.sep);

const input = opt('in'), output = opt('out');
if (!input || !output) fail('Usage: node annotate.js --in <image> --out <file.png> --box x,y,w,h [--note text] [--box … --note …]');
if (!inside(input) || !inside(output)) fail('--in and --out must be inside the current (project) folder');
if (!/\.png$/i.test(output)) fail('--out must be a .png file');
if (path.resolve(input).toLowerCase() === path.resolve(output).toLowerCase()) fail('--out must be a new file: the original is kept unchanged');
let buf;
try { buf = fs.readFileSync(input); } catch { fail(`Cannot read ${input}`); }
const type = buf[0] === 0x89 ? 'image/png' : buf[0] === 0xff ? 'image/jpeg' : null;
if (!type || buf.length > 15e6) fail('--in must be a PNG or JPEG image (max 15 MB)');

const boxes = [];
for (let i = 0; i < args.length; i++) {
  if ((args[i] === '--box' || args[i] === '--ok') && args[i + 1]) {
    const ok = args[i] === '--ok';
    const n = args[++i].split(',').map(Number);
    if (n.length !== 4 || n.some((v) => !Number.isFinite(v) || v < 0 || v > 20000)) fail(`Bad --box "${args[i]}": use x,y,width,height in pixels`);
    boxes.push({ x: n[0], y: n[1], w: n[2], h: n[3], note: '', color: ok ? '#0a7c2f' : '#e00000' });
  } else if (args[i] === '--note' && args[i + 1] && boxes.length) boxes[boxes.length - 1].note = String(args[++i]).slice(0, 160);
}
if (!boxes.length || boxes.length > 9) fail('Give 1 to 9 --box values');

(async () => {
  let pw;
  try { pw = require('playwright-core'); } catch { fail('Playwright is not installed: run "npm install" in the server folder'); }
  let browser = null;
  for (const channel of ['msedge', 'chrome']) { try { browser = await pw.chromium.launch({ channel, headless: true }); break; } catch { /* next */ } }
  if (!browser) fail('No Edge or Chrome found for Playwright');
  try {
    const page = await browser.newPage();
    const dataUrl = await page.evaluate(async ({ src, list }) => {
      const img = new Image();
      await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = src; });
      const c = document.createElement('canvas');
      c.width = img.naturalWidth; c.height = img.naturalHeight;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0);
      let red = '#e00000';
      g.font = '600 15px Arial, sans-serif';
      list.forEach((b, i) => {
        red = b.color || '#e00000';
        const n = i + 1;
        g.lineWidth = 4; g.strokeStyle = 'rgba(255,255,255,.85)'; g.strokeRect(b.x - 5, b.y - 5, b.w + 10, b.h + 10);
        g.lineWidth = 3; g.strokeStyle = red; g.strokeRect(b.x - 4, b.y - 4, b.w + 8, b.h + 8);
        g.fillStyle = red; g.beginPath(); g.arc(b.x - 4, b.y - 4, 13, 0, Math.PI * 2); g.fill();
        g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(String(n), b.x - 4, b.y - 3);
        if (!b.note) return;
        const text = `${n}. ${b.note}`;
        g.textAlign = 'left'; g.textBaseline = 'alphabetic';
        const tw = Math.min(g.measureText(text).width, c.width - 20);
        // Place the note where it hides the least: right of the box, else below, else above.
        let lx, ly, ax, ay, tx, ty;
        if (b.x + b.w + 60 + tw + 20 <= c.width) {
          lx = b.x + b.w + 60; ly = Math.min(Math.max(4, b.y + b.h / 2 - 15), c.height - 34);
          ax = lx; ay = ly + 15; tx = b.x + b.w + 8; ty = b.y + b.h / 2;
        } else if (b.y + b.h + 74 <= c.height) {
          lx = Math.min(Math.max(8, b.x), c.width - tw - 28); ly = b.y + b.h + 40;
          ax = lx + 12; ay = ly; tx = b.x + Math.min(b.w, 200) * 0.3; ty = b.y + b.h + 6;
        } else {
          lx = Math.min(Math.max(8, b.x), c.width - tw - 28); ly = Math.max(4, b.y - 70);
          ax = lx + 12; ay = ly + 30; tx = b.x + Math.min(b.w, 200) * 0.3; ty = b.y - 6;
        }
        g.fillStyle = red; g.fillRect(lx, ly, tw + 20, 30);
        g.fillStyle = '#fff'; g.fillText(text, lx + 10, ly + 20, tw);
        // arrow from the note to the box
        g.strokeStyle = red; g.lineWidth = 3; g.beginPath(); g.moveTo(ax, ay); g.lineTo(tx, ty); g.stroke();
        const ang = Math.atan2(ty - ay, tx - ax);
        g.fillStyle = red; g.beginPath(); g.moveTo(tx, ty);
        g.lineTo(tx - 12 * Math.cos(ang - 0.45), ty - 12 * Math.sin(ang - 0.45));
        g.lineTo(tx - 12 * Math.cos(ang + 0.45), ty - 12 * Math.sin(ang + 0.45)); g.closePath(); g.fill();
      });
      return c.toDataURL('image/png');
    }, { src: `data:${type};base64,${buf.toString('base64')}`, list: boxes });
    fs.mkdirSync(path.dirname(path.resolve(output)), { recursive: true });
    fs.writeFileSync(output, Buffer.from(dataUrl.split(',')[1], 'base64'));
    console.log(JSON.stringify({ ok: true, file: path.relative(here, path.resolve(output)), marks: boxes.length }));
  } finally { await browser.close().catch(() => {}); }
})().catch((e) => fail(e.message));
