// Evidence images for end users: every screenshot attached to a ticket gets a header strip ABOVE the screenshot (nothing
// on the screen is covered) with the work item, the test case, a PASSED / FAILED badge, a plain caption, and who took it
// when (agent, time, org). Drawn in a headless browser canvas (Playwright + installed Edge / Chrome), one browser for
// all screenshots of a step. The original screenshot is kept unchanged.

const fs = require('node:fs');
const path = require('node:path');

const STATUS = {
  PASSED: { bg: '#0a7c2f', text: 'PASSED' },
  FAILED: { bg: '#c4001a', text: 'FAILED' },
  BLOCKED: { bg: '#a15c00', text: 'BLOCKED' },
  INFO: { bg: '#5a6872', text: 'EVIDENCE' },
};

/** Normalise an agent's result word. */
function statusOf(v) {
  const s = String(v || '').toUpperCase();
  if (/PASS|APPROVED|OK|VERIFIED/.test(s)) return 'PASSED';
  if (/FAIL|DEFECT|CHANGES|BUG|REOPEN/.test(s)) return 'FAILED';
  if (/BLOCK|NOT[_ ]EXECUTED|SKIP/.test(s)) return 'BLOCKED';
  return 'INFO';
}

/** A caption that is a sentence for people: no JSON, quotes, folder paths or file names. */
function cleanCaption(text, file) {
  let s = String(text || '')
    .replace(/["{}[\]]/g, ' ')
    .replace(/\b(original_?screenshot|annotated_?screenshot|caption|file|evidence)\s*:/gi, ' ')
    .replace(/[\w.\/\\-]*\.cc-screenshots[\w.\/\\-]*/g, ' ')
    .replace(/\b[\w-]+\.(png|jpe?g|webp)\b/gi, ' ')
    .replace(/^\s*(TC-[\w-]+)\s*:\s*/i, '$1: ')
    .replace(/\(\s*\)/g, ' ')
    .replace(/\s{2,}/g, ' ').replace(/^[\s,:;.\-–]+|[\s,:;]+$/g, '').trim();
  if (s.length < 4) s = String(file || '').replace(/\.[a-z]+$/i, '').replace(/^s\d+-/, '').replace(/^\d+-/, '').replace(/-marked$/, ' (marked)').replace(/[-_]+/g, ' ').trim();
  return s.charAt(0).toUpperCase() + s.slice(1, 300);
}

/**
 * Stamp several images. items: [{ src, dst, title, caption, status, footer }]. Returns the dst paths written.
 * Never throws: an image that cannot be stamped is skipped (the original is then used).
 */
async function stampAll(items) {
  if (!items.length) return [];
  let pw;
  try { pw = require('playwright-core'); } catch { return []; }
  let browser = null;
  for (const channel of ['msedge', 'chrome']) { try { browser = await pw.chromium.launch({ channel, headless: true }); break; } catch { /* next */ } }
  if (!browser) return [];
  const done = [];
  try {
    const page = await browser.newPage();
    for (const it of items) {
      try {
        const buf = fs.readFileSync(it.src);
        const type = buf[0] === 0x89 ? 'image/png' : buf[0] === 0xff ? 'image/jpeg' : 'image/webp';
        const st = STATUS[it.status] || STATUS.INFO;
        const dataUrl = await page.evaluate(async ({ src, title, caption, footer, st }) => {
          const img = new Image();
          await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = src; });
          const W = Math.max(img.naturalWidth, 900);
          const k = Math.max(1, W / 1440); // text scales with wide screenshots
          const pad = Math.round(24 * k), f1 = Math.round(24 * k), f2 = Math.round(19 * k), f3 = Math.round(15 * k), lh = Math.round(f2 * 1.4);
          const c = document.createElement('canvas');
          const g = c.getContext('2d');
          // wrap the caption to the width (at most 3 lines)
          g.font = `${f2}px Segoe UI, Arial, sans-serif`;
          const words = String(caption).split(/\s+/);
          const lines = [];
          let cur = '';
          for (const w of words) {
            const t = cur ? `${cur} ${w}` : w;
            if (g.measureText(t).width > W - 2 * pad && cur) { lines.push(cur); cur = w; } else cur = t;
          }
          if (cur) lines.push(cur);
          if (lines.length > 3) { lines.length = 3; lines[2] = `${lines[2].replace(/\s+\S*$/, '')} …`; }
          const bannerH = pad + f1 + Math.round(12 * k) + lines.length * lh + Math.round(8 * k) + f3 + pad;
          c.width = W; c.height = bannerH + img.naturalHeight;
          g.fillStyle = '#ffffff'; g.fillRect(0, 0, W, c.height);
          g.fillStyle = '#16202e'; g.fillRect(0, 0, W, bannerH);
          // status badge (right) + title (left)
          g.font = `bold ${f3}px Segoe UI, Arial, sans-serif`;
          const bw = g.measureText(st.text).width + 2 * Math.round(14 * k), bh = Math.round(f1 * 1.35);
          const bx = W - pad - bw, by = pad - Math.round(4 * k);
          g.fillStyle = st.bg; g.beginPath(); g.roundRect ? g.roundRect(bx, by, bw, bh, bh / 2) : g.rect(bx, by, bw, bh); g.fill();
          g.fillStyle = '#ffffff'; g.textBaseline = 'middle'; g.fillText(st.text, bx + Math.round(14 * k), by + bh / 2);
          g.textBaseline = 'alphabetic';
          g.font = `bold ${f1}px Segoe UI, Arial, sans-serif`; g.fillStyle = '#ffffff';
          g.fillText(title, pad, pad + f1 - Math.round(4 * k), bx - 2 * pad);
          g.font = `${f2}px Segoe UI, Arial, sans-serif`; g.fillStyle = '#e8edf4';
          lines.forEach((l, i) => g.fillText(l, pad, pad + f1 + Math.round(12 * k) + (i + 1) * lh - Math.round(6 * k)));
          g.font = `${f3}px Segoe UI, Arial, sans-serif`; g.fillStyle = '#9fb0c6';
          g.fillText(footer, pad, bannerH - pad + Math.round(4 * k));
          g.drawImage(img, 0, bannerH);
          return c.toDataURL('image/png');
        }, { src: `data:${type};base64,${buf.toString('base64')}`, title: it.title, caption: it.caption, footer: it.footer, st });
        fs.writeFileSync(it.dst, Buffer.from(dataUrl.split(',')[1], 'base64'));
        done.push(it.dst);
      } catch { /* skip this image */ }
    }
  } finally { await browser.close().catch(() => {}); }
  return done;
}

/** The "screenshots" list an agent wrote in its handoff JSON: [{ file, test_case, result, caption }]. */
function metaFromReport(text) {
  const out = new Map();
  for (const b of [...String(text || '').matchAll(/```json\s*([\s\S]*?)```/gi)]) {
    let j = null;
    try { j = JSON.parse(b[1]); } catch { try { j = JSON.parse(b[1].replace(/"(?:[^"\\]|\\.)*"/gs, (m) => m.replace(/\n/g, '\\n')).replace(/,\s*([}\]])/g, '$1')); } catch { /* not JSON */ } }
    const list = Array.isArray(j?.screenshots) ? j.screenshots : Array.isArray(j?.evidence) ? j.evidence : [];
    for (const s of list) {
      const f = path.basename(String(s?.file || s?.name || '')).toLowerCase();
      if (f) out.set(f.replace(/\.[a-z]+$/, ''), { testCase: String(s.test_case || s.testCase || '').slice(0, 40), result: s.result || s.status || '', caption: String(s.caption || s.description || '').slice(0, 300) });
    }
  }
  return out;
}

module.exports = { stampAll, statusOf, cleanCaption, metaFromReport, STATUS };
