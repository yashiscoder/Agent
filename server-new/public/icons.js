/* Lucide icons everywhere (replaces the 3D emoji images). Data: lucide.js (window.LUCIDE, ISC license).
   1. The left menu gets a Lucide icon per page.
   2. In the interface, an emoji that has a Lucide match (agent icons, workflow steps, badges, notes) is shown as that
      line icon in the current text colour. Text the user types or reads as code is left alone: inputs, text areas,
      selects, code, raw logs and the chat's own text. The emoji stays as the icon's accessible label. */
(function () {
  'use strict';
  const L = window.LUCIDE;
  if (!L) return;
  const NS = 'http://www.w3.org/2000/svg';
  const SKIP = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'SCRIPT', 'STYLE', 'CODE', 'PRE', 'KBD', 'SAMP', 'svg', 'SVG', 'TITLE']);
  const SKIP_SEL = '[contenteditable], .no-icons, .no-3d, .dev-pane pre, .rt-code, .log-raw';
  const norm = (e) => e.replace(/️/g, '');

  function svg(name, cls) {
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('class', cls);
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = L.icons[name]; // static markup from lucide.js
    return s;
  }
  function icon(emoji) {
    const name = L.emoji[norm(emoji)];
    const span = document.createElement('span');
    span.className = 'lu-wrap';
    span.setAttribute('role', 'img');
    span.setAttribute('aria-label', emoji);
    span.dataset.emoji = emoji; // copy / debugging: the original character
    span.appendChild(svg(name, `lu lu-${name}`));
    return span;
  }

  function rail() {
    for (const a of document.querySelectorAll('#rail a[data-nav]')) {
      const name = L.rail[a.dataset.nav];
      const old = a.querySelector('svg.ico');
      if (!name || !L.icons[name] || !old || old.dataset.lu) continue;
      const s = svg(name, 'ico lu-rail');
      s.dataset.lu = name;
      old.replaceWith(s);
    }
  }

  const keys = Object.keys(L.emoji).sort((a, b) => b.length - a.length).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(?:${keys.join('|')})\\uFE0F?`, 'gu');

  /** Swap mapped emoji in the text nodes under root. */
  function swap(root) {
    if (!root) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        re.lastIndex = 0;
        if (!re.test(n.nodeValue)) return NodeFilter.FILTER_REJECT;
        const p = n.parentElement;
        if (!p || SKIP.has(p.tagName) || p.closest(SKIP_SEL) || p.closest('select, textarea, pre, code, .lu-wrap')) return NodeFilter.FILTER_REJECT;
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
        frag.appendChild(icon(m[0]));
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

  function start() {
    rail();
    swap(document.body);
    new MutationObserver((list) => {
      for (const m of list) {
        if (m.type === 'characterData') queue(m.target);
        for (const n of m.addedNodes) if (n.nodeType === 1 || n.nodeType === 3) queue(n);
      }
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  }
  window.LucideIcons = { svg: (name, cls = 'lu') => (L.icons[name] ? svg(name, cls) : null) };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
