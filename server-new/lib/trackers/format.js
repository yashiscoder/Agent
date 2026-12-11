// Markdown (what the agents write) → the comment format of each ticket system:
//   Jira Cloud (REST v3)          → Atlassian Document Format (ADF)
//   Jira Server / Data Center (v2) → Jira wiki markup
//   Azure DevOps                    → HTML
//   GitHub, GitLab, Assembla        → Markdown (as is)
// Supported: headings, paragraphs, **bold**, *italic*, ~~strike~~, `code`, ```code blocks```, bullet / numbered lists
// (nested by indentation), > quotes, --- rules, [links](url), bare URLs and simple | tables |.

// ---------- block parser (one shared tree) ----------
function parseBlocks(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let i = 0;
  const isList = (l) => /^(\s*)([-*+]|\d{1,3}[.)])\s+/.exec(l);
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line))) { // fenced code
      const fence = m[1], lang = m[2], body = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${fence}\\s*$`).test(lines[i])) body.push(lines[i++]);
      i++;
      blocks.push({ type: 'code', lang, text: body.join('\n') });
      continue;
    }
    if ((m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) { blocks.push({ type: 'heading', level: m[1].length, text: m[2] }); i++; continue; }
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) { blocks.push({ type: 'rule' }); i++; continue; }
    if (/^\s*>/.test(line)) {
      const body = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) body.push(lines[i++].replace(/^\s*>\s?/, ''));
      blocks.push({ type: 'quote', children: parseBlocks(body.join('\n')) });
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const row = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const head = row(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(row(lines[i++]));
      blocks.push({ type: 'table', head, rows });
      continue;
    }
    if (isList(line)) {
      // a list: items with their indentation; nested lists by deeper indentation
      const items = [];
      while (i < lines.length && (isList(lines[i]) || (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && items.length))) {
        const lm = isList(lines[i]);
        // a bullet list followed by a numbered one (or the reverse) at the same level: a new list starts
        if (lm && items.length && lm[1].replace(/\t/g, '    ').length <= items[0].indent && /\d/.test(lm[2]) !== items[0].ordered) break;
        if (lm) items.push({ indent: lm[1].replace(/\t/g, '    ').length, ordered: /\d/.test(lm[2]), text: lines[i].slice(lm[0].length) });
        else items[items.length - 1].text += ` ${lines[i].trim()}`; // continuation line
        i++;
      }
      blocks.push(buildList(items, 0, items.length ? items[0].indent : 0).list);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !isList(lines[i]) && !/^\s*(```|~~~|#{1,6}\s|>)/.test(lines[i])) para.push(lines[i++].trim());
    blocks.push({ type: 'paragraph', lines: para });
  }
  return blocks;
}

function buildList(items, start, indent) {
  const list = { type: 'list', ordered: items[start]?.ordered || false, items: [] };
  let i = start;
  while (i < items.length && items[i].indent >= indent) {
    if (items[i].indent > indent && list.items.length) {
      const sub = buildList(items, i, items[i].indent);
      list.items[list.items.length - 1].children.push(sub.list);
      i = sub.next;
      continue;
    }
    list.items.push({ text: items[i].text, children: [] });
    i++;
  }
  return { list, next: i };
}

// ---------- inline parser: text with marks ----------
const INLINE = /(`[^`]+`)|(\*\*[^*]+\*\*|__[^_]+__)|(~~[^~]+~~)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))|(https?:\/\/[^\s<>)\]]+[^\s<>)\].,;:!?'"])|((?<![\w*])\*(?!\s)[^*]+?(?<!\s)\*(?![\w*])|(?<![\w_])_(?!\s)[^_]+?(?<!\s)_(?![\w_]))/g;

function parseInline(text) {
  const out = [];
  let last = 0;
  const s = String(text || '');
  for (const m of s.matchAll(INLINE)) {
    if (m.index > last) out.push({ text: s.slice(last, m.index), marks: [] });
    const t = m[0];
    if (m[1]) out.push({ text: t.slice(1, -1), marks: ['code'] });
    else if (m[2]) out.push(...parseInline(t.slice(2, -2)).map((n) => ({ ...n, marks: [...new Set([...n.marks, 'strong'])] })));
    else if (m[3]) out.push(...parseInline(t.slice(2, -2)).map((n) => ({ ...n, marks: [...new Set([...n.marks, 'strike'])] })));
    else if (m[4]) { const lm = /^\[([^\]]+)\]\((.+)\)$/.exec(t); out.push({ text: lm[1], marks: [], href: lm[2] }); }
    else if (m[6]) out.push({ text: t, marks: [], href: t });
    else if (m[7]) out.push(...parseInline(t.slice(1, -1)).map((n) => ({ ...n, marks: [...new Set([...n.marks, 'em'])] })));
    last = m.index + t.length;
  }
  if (last < s.length) out.push({ text: s.slice(last), marks: [] });
  return out.filter((n) => n.text);
}

// ---------- ADF (Jira Cloud) ----------
function adfInline(text) {
  return parseInline(text).map((n) => {
    // ADF: the code mark may only be combined with a link
    const marks = (n.marks.includes('code') ? ['code'] : n.marks).map((t) => ({ type: t }));
    if (n.href) marks.push({ type: 'link', attrs: { href: n.href } });
    return { type: 'text', text: n.text, ...(marks.length ? { marks } : {}) };
  });
}
function adfParagraphLines(lines) {
  const content = [];
  lines.forEach((l, k) => { if (k) content.push({ type: 'hardBreak' }); content.push(...adfInline(l)); });
  return { type: 'paragraph', content };
}
function adfBlock(b) {
  switch (b.type) {
    case 'heading': return { type: 'heading', attrs: { level: Math.min(6, Math.max(1, b.level)) }, content: adfInline(b.text) };
    case 'code': return { type: 'codeBlock', ...(b.lang ? { attrs: { language: b.lang } } : {}), content: b.text ? [{ type: 'text', text: b.text }] : [] };
    case 'rule': return { type: 'rule' };
    case 'quote': return { type: 'blockquote', content: b.children.map(adfBlock).filter((x) => ['paragraph', 'bulletList', 'orderedList', 'codeBlock'].includes(x.type)) };
    case 'list': return { type: b.ordered ? 'orderedList' : 'bulletList', content: b.items.map((it) => ({ type: 'listItem', content: [adfParagraphLines([it.text]), ...it.children.map(adfBlock)] })) };
    case 'table': {
      const cell = (type, txt) => ({ type, content: [adfParagraphLines([txt || ' '])] });
      return { type: 'table', content: [{ type: 'tableRow', content: b.head.map((h) => cell('tableHeader', h)) }, ...b.rows.map((r) => ({ type: 'tableRow', content: b.head.map((_, k) => cell('tableCell', r[k] || '')) }))] };
    }
    default: return adfParagraphLines(b.lines);
  }
}
/** Markdown → Atlassian Document Format (Jira Cloud comments). */
function toAdf(md) {
  const content = parseBlocks(md).map(adfBlock);
  return { type: 'doc', version: 1, content: content.length ? content : [{ type: 'paragraph', content: [] }] };
}

// ---------- Jira wiki markup (Server / Data Center) ----------
const wikiEsc = (t) => t.replace(/([{}[\]])/g, '\\$1');
function wikiInline(text) {
  return parseInline(text).map((n) => {
    if (n.marks.includes('code')) return `{{${n.text}}}`;
    let t = wikiEsc(n.text);
    if (n.href) t = `[${t === n.href ? n.href : t}|${n.href}]`;
    if (n.marks.includes('strong')) t = `*${t}*`;
    if (n.marks.includes('em')) t = `_${t}_`;
    if (n.marks.includes('strike')) t = `-${t}-`;
    return t;
  }).join('');
}
function wikiBlock(b, depth = 1) {
  switch (b.type) {
    case 'heading': return `h${b.level}. ${wikiInline(b.text)}`;
    case 'code': return `{code${b.lang ? `:${b.lang}` : ''}}\n${b.text}\n{code}`;
    case 'rule': return '----';
    case 'quote': return `{quote}\n${b.children.map((c) => wikiBlock(c)).join('\n\n')}\n{quote}`;
    case 'list': {
      const mark = (b.ordered ? '#' : '*').repeat(depth);
      return b.items.map((it) => [`${mark} ${wikiInline(it.text)}`, ...it.children.map((c) => wikiBlock(c, depth + 1))].join('\n')).join('\n');
    }
    case 'table': return [`||${b.head.map(wikiInline).join('||')}||`, ...b.rows.map((r) => `|${b.head.map((_, k) => wikiInline(r[k] || ' ')).join('|')}|`)].join('\n');
    default: return b.lines.map(wikiInline).join('\n');
  }
}
/** Markdown → Jira wiki markup (Jira Server / Data Center comments). */
const toJiraWiki = (md) => parseBlocks(md).map((b) => wikiBlock(b)).join('\n\n');

// ---------- HTML (Azure DevOps) ----------
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function htmlInline(text) {
  return parseInline(text).map((n) => {
    let t = n.marks.includes('code') ? `<code>${esc(n.text)}</code>` : esc(n.text);
    if (n.marks.includes('strong')) t = `<b>${t}</b>`;
    if (n.marks.includes('em')) t = `<i>${t}</i>`;
    if (n.marks.includes('strike')) t = `<s>${t}</s>`;
    if (n.href && /^https?:\/\//.test(n.href)) t = `<a href="${esc(n.href)}">${t}</a>`;
    return t;
  }).join('');
}
function htmlBlock(b) {
  switch (b.type) {
    case 'heading': return `<h${b.level}>${htmlInline(b.text)}</h${b.level}>`;
    case 'code': return `<pre><code>${esc(b.text)}</code></pre>`;
    case 'rule': return '<hr>';
    case 'quote': return `<blockquote>${b.children.map(htmlBlock).join('')}</blockquote>`;
    case 'list': return `<${b.ordered ? 'ol' : 'ul'}>${b.items.map((it) => `<li>${htmlInline(it.text)}${it.children.map(htmlBlock).join('')}</li>`).join('')}</${b.ordered ? 'ol' : 'ul'}>`;
    case 'table': return `<table><tr>${b.head.map((h) => `<th>${htmlInline(h)}</th>`).join('')}</tr>${b.rows.map((r) => `<tr>${b.head.map((_, k) => `<td>${htmlInline(r[k] || '')}</td>`).join('')}</tr>`).join('')}</table>`;
    default: return `<p>${b.lines.map(htmlInline).join('<br>')}</p>`;
  }
}
/** Markdown → HTML (Azure DevOps comments). */
const toHtml = (md) => parseBlocks(md).map(htmlBlock).join('');

module.exports = { toAdf, toJiraWiki, toHtml, parseBlocks, parseInline };
