/* 3D icons (Microsoft Fluent Emoji 3D, MIT: public/icons3d/LICENSE.txt), stored in the app so they work offline.
   1. The left menu gets a 3D icon per page.
   2. Everywhere in the interface, an emoji that has a 3D version (agent icons, workflow steps, badges, notes) is shown
      as that 3D image. Text the user types or reads as code is left alone: inputs, text areas, selects, code, logs of
      raw output, and the chat's own text. The original emoji stays in the image's alt text (copy / screen readers). */
(function () {
  'use strict';
  const RAIL = { new: '✏', tickets: '🎫', agents: '📡', team: '🤖', workflows: '🔀', skills: '🧠', memory: '📓', deployments: '🚀', projects: '📁', usage: '📊', settings: '⚙' };
  const SKIP = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'SCRIPT', 'STYLE', 'CODE', 'PRE', 'KBD', 'SAMP', 'svg', 'SVG', 'TITLE']);
  const SKIP_SEL = '[contenteditable], .no-3d, .dev-pane pre, .rt-code, .log-raw';
  let map = null, re = null;

  const norm = (e) => e.replace(/️/g, '');
  const img = (emoji) => {
    const i = document.createElement('img');
    i.className = 'i3d';
    i.src = `/icons3d/${map[norm(emoji)]}`;
    i.alt = emoji; i.draggable = false; i.decoding = 'async';
    return i;
  };

  function rail() {
    for (const a of document.querySelectorAll('#rail a[data-nav]')) {
      const e = RAIL[a.dataset.nav];
      const svg = a.querySelector('svg.ico');
      if (!e || !map[e] || !svg || a.querySelector('.i3d')) continue;
      const i = img(e); i.classList.add('i3d-rail');
      svg.replaceWith(i);
    }
  }

  /** Swap mapped emoji in the text nodes under root. */
  function swap(root) {
    if (!re || !root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        if (!re.test(n.nodeValue)) return NodeFilter.FILTER_REJECT;
        re.lastIndex = 0;
        const p = n.parentElement;
        if (!p || SKIP.has(p.tagName) || p.closest(SKIP_SEL) || p.closest('select, textarea, pre, code')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      const text = n.nodeValue;
      const frag = document.createDocumentFragment();
      let last = 0;
      re.lastIndex = 0;
      for (let m; (m = re.exec(text));) {
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        frag.appendChild(img(m[0]));
        last = m.index + m[0].length;
      }
      if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
      n.replaceWith(frag);
    }
    re.lastIndex = 0;
  }

  let queued = new Set(), scheduled = false;
  function queue(node) {
    queued.add(node);
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      const list = [...queued]; queued = new Set();
      for (const n of list) if (n.isConnected) swap(n.nodeType === 3 ? n.parentNode : n);
    });
  }

  async function start() {
    try { map = await (await fetch('/icons3d/map.json')).json(); } catch { return; } // no icons: keep the plain look
    const keys = Object.keys(map).sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    re = new RegExp(`(?:${keys.join('|')})\\uFE0F?`, 'gu');
    rail();
    swap(document.body);
    new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === 'characterData') queue(m.target);
        for (const n of m.addedNodes) if (n.nodeType === 1 || n.nodeType === 3) queue(n);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
