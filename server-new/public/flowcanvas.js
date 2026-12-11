/* Workflow canvas: every step of a chat (trigger → agents → result) as nodes on a
   pannable / zoomable dot-grid canvas, joined by curved connectors that show what already ran and what is running.
   Also exposes FlowModel.columns(run), the step model the flow-builder agent path (flowbuilder.js) reuses.
   Uses helpers from app.js at call time (esc, agentMeta, stageColor, askSummary, fmtNum, totalTokens, MODE_LABEL, sourceLabel). */
(function () {
  'use strict';

  const BAD = ['failed', 'interrupted'];
  const VERIFIERS = ['tester', 'reviewer', 'security'];
  const stageStatus = (s) => (s.status === 'done' ? 'done' : s.status || 'queued');

  /** What started the chat: shown as the trigger node. */
  function trigger(run) {
    const src = run.source || {};
    let icon = '✍️', name = 'Story', sub = 'started by you';
    if (src.scheduleId || src.type === 'schedule') { icon = '⏰'; name = 'Schedule'; sub = src.scheduleName || 'on a timer'; }
    else if (src.type === 'setup' || run.mode === 'setup') { icon = '⚙️'; name = 'Project setup'; sub = 'started by you'; }
    else if (src.type === 'webhook') { icon = '🪝'; name = 'Webhook'; sub = 'incoming call'; }
    else if (src.type && src.type !== 'ui') {
      icon = '🎫'; name = src.key || `#${src.id ?? src.number ?? ''}`;
      sub = `${typeof sourceLabel === 'function' ? sourceLabel(src) : 'Ticket'}${src.via === 'webhook' ? ' · webhook' : ''}${src.batchTotal ? ` · batch ${src.batchIndex}/${src.batchTotal}` : ''}`;
    }
    return { key: 'trigger', kind: 'trigger', icon, name, sub, status: 'done', tip: `Trigger: ${name} (${sub})` };
  }

  function agentNode(s) {
    const st = stageStatus(s);
    const usage = s.agent === 'deployer' ? '' : `${fmtNum(totalTokens(s.usage))} tok`; // deploys use no tokens
    return {
      key: s.id, stageId: s.id, agent: s.agent, kind: 'agent', icon: s.icon || agentMeta(s.agent).icon, name: s.name || agentMeta(s.agent).name,
      sub: s.status === 'input' ? askSummary(s.needsInput) : s.label || '', status: st, color: stageColor(s.id),
      verdict: s.verdict || (s.applyResult && s.applyResult !== 'applied' ? s.applyResult : ''),
      good: ['PASS', 'APPROVED', 'clean', 'merged'].includes(s.verdict || s.applyResult),
      retries: (s.attempt || 1) - 1, activity: s.status === 'running' ? s.activity || '' : '', meta: usage,
      needs: s.status === 'input' ? (s.needsInput?.kind === 'permission' ? 'needs permission' : 'needs input') : '',
      tip: `${s.name}${s.label ? `: ${s.label}` : ''}\n${st === 'input' ? 'waiting for you' : st}${s.worktree ? ' · own git worktree' : ''} · ${usage}${s.files?.length ? `\nFiles: ${s.files.join(', ')}` : ''}\nClick to open this agent's log`,
      sel: { key: s.id, kind: 'agent', title: s.name, icon: s.icon, stageIds: [s.id] },
    };
  }

  /** Deploys started with the chat's Deploy button (workflow deploy steps are stages instead). */
  const DEPLOY_ST = { running: 'running', done: 'done', failed: 'failed', stopped: 'stopped' };
  function manualDeploys(run) {
    return (run.deploys || []).filter((d) => !d.stage).map((d) => ({
      key: `dep-${d.id}`, kind: 'deploy', icon: d.icon || '🚀', name: 'Deploy', sub: d.name, status: DEPLOY_ST[d.status] || 'queued', color: '#0b827c',
      activity: d.status === 'running' ? 'deploying…' : '', meta: d.status === 'failed' ? 'failed' : d.url ? 'open pipeline ↗' : '',
      tip: `Deploy to ${d.name}: ${d.status}${d.error ? `\n${d.error}` : d.summary ? `\n${d.summary}` : ''}\nClick to open the deploy log`,
      sel: { key: `dep-${d.id}`, kind: 'deploy', title: `Deploy: ${d.name}`, icon: d.icon || '🚀', stageIds: [d.id], deployIds: [d.id] },
    }));
  }
let curCustom = {}; // custom agents of the chat being drawn (workflow chats)
  const metaOf = (agent) => curCustom[agent] || agentMeta(agent);
  const ghost = (agent, status = 'queued', sub = '') => ({ key: '', agent, kind: 'ghost', icon: metaOf(agent).icon, name: metaOf(agent).name, sub, status, color: 'var(--faint)', tip: `${metaOf(agent).name}: ${status === 'next' ? 'waits for your Continue' : 'not started yet'}` });

  /** Columns of steps, left to right. Each column: { key, label, nodes:[…] }. Retried (superseded) attempts are left out. */
  function columns(run) {
    curCustom = run.flow?.custom || {};
    const cols = [{ key: 'c-trigger', label: 'Trigger', nodes: [trigger(run)] }];
    const f = run.flow;
    if (!f) {
      const map = { running: 'running', completed: 'done', failed: 'failed', interrupted: 'failed', stopped: 'stopped', pending: 'queued', waiting: 'done' };
      const needs = run.needsInput;
      const st = needs ? 'input' : map[run.status] || 'queued';
      cols.push({ key: 'c-claude', label: (typeof MODE_LABEL !== 'undefined' && MODE_LABEL[run.mode]) || 'Claude', nodes: [{
        key: 'claude', kind: 'agent', icon: '✳️', name: 'Claude', color: 'var(--accent)', status: st,
        sel: { key: 'claude', kind: 'agent', title: 'Claude', icon: '✳️', stageIds: null },
        sub: needs ? (needs.kind === 'permission' ? 'needs permission' : 'asked you a question') : run.status === 'waiting' ? 'ready for your reply' : `${run.turns || 0} turn${run.turns === 1 ? '' : 's'}`,
        needs: needs ? 'needs input' : '', meta: `${fmtNum(totalTokens(run.usage))} tok`, tip: 'Claude' }] });
      cols.push({ key: 'c-end', label: 'Result', nodes: [{ key: 'end', kind: 'end', icon: run.status === 'completed' || run.status === 'waiting' ? '🏁' : '⚑', name: 'Result',
        sub: run.status === 'completed' ? 'finished' : run.status === 'waiting' ? 'turn finished' : BAD.includes(run.status) ? 'did not finish' : 'not yet',
        status: run.status === 'completed' || run.status === 'waiting' ? 'done' : BAD.includes(run.status) ? 'failed' : 'queued' }] });
      return cols;
    }
    f.phases.forEach((p, i) => {
      const nodes = f.stages.filter((s) => s.phase === i && !s.supersededBy).map(agentNode);
      if (nodes.length) cols.push({ key: `c-p${i}`, label: p.label.replace(/ ×\d+ in parallel/, ''), nodes });
    });
    if (f.awaiting) {
      cols.push({ key: 'c-await', label: `${f.awaiting.label} · needs your OK`, gate: true, nodes: f.awaiting.items.map((it) => ghost(it.agent, 'next', it.label || 'waits for Continue')) });
    }
    if (!f.done && f.workflow) {
      // Workflow chats: the steps still ahead, from the saved graph (Approval steps as pause nodes).
      const steps = f.workflow.steps;
      const last = f.phases.at(-1);
      // after a fix the checked step runs again; a step done in turns (no git) has parts still to come
      let i = !last ? 0 : last.kind === 'fix' || last.part + 1 < (last.parts || 1) ? last.step : last.step + 1;
      if (f.awaiting) { while (i < steps.length && steps[i].gate) i++; i++; } // the awaited step is already drawn
      for (; i < steps.length; i++) {
        const st = steps[i];
        cols.push(st.gate
          ? { key: `c-w${i}`, label: 'Your approval', gate: true, nodes: [{ key: '', kind: 'ghost', icon: '⏸', name: 'Approval', sub: 'pauses for your OK', status: 'queued', color: 'var(--accent)' }] }
          : { key: `c-w${i}`, label: st.label, nodes: st.agents.map((a) => ghost(a)) });
      }
    } else if (!f.done && !f.awaiting) {
      const kinds = f.phases.map((p) => p.kind);
      const ahead = [];
      if (run.mode === 'setup') {
        const o = f.setup || {};
        const scan = [...(o.installer === false ? [] : ['installer']), ...(o.scouts || ['scout_stack', 'scout_data', 'scout_build', 'scout_arch'])];
        if (scan.length && !kinds.length) ahead.push(['Install + scan', scan]);
        if (o.writeContext !== false && !kinds.includes('setup-write')) ahead.push(['/ai-context-update', Array(o.chunks || 4).fill('writer')]);
        if (o.finalCheck && !kinds.includes('setup-check')) ahead.push(['Check context', ['ctx_checker']]);
      } else {
        if (!kinds.length && f.agents.includes('planner')) ahead.push(['Plan', ['planner']]);
        if (!kinds.includes('develop')) ahead.push([`Develop${f.parallel > 1 && f.git !== false ? ` ×≤${f.parallel}` : ''}`, ['developer']]);
        const verifiers = f.agents.filter((a) => VERIFIERS.includes(a));
        if (verifiers.length && kinds.at(-1) !== 'verify') ahead.push(['Verify', verifiers]);
      }
      for (const [label, ids] of ahead) cols.push({ key: `c-a-${label}`, label, nodes: ids.map((id) => ghost(id)) });
    }
    cols.push({ key: 'c-end', label: 'Result', nodes: [{ key: 'end', kind: 'end', icon: f.done ? (f.note ? '⚠️' : '🏁') : '⚑', name: f.done ? (f.note ? 'Open problems' : 'Complete') : 'Result',
      sub: f.done ? f.note || `${f.loops} fix loop${f.loops === 1 ? '' : 's'}` : 'not yet', status: f.done ? (f.note ? 'failed' : 'done') : 'queued', tip: f.note || '' }] });
    for (const c of cols) c.nodes.forEach((n, i) => { if (!n.key) n.key = `${c.key}-${i}`; });
    return cols;
  }

  // ---------- canvas ----------
  const NODE = 56, COLW = 184, ROWH = 106, PAD = 56, TOP = 30;
  const views = new WeakMap(); // container → { x, y, k, sig, touched, model }

  /**
   * Workflow chats: the graph exactly as drawn in the Workflows editor (same positions and connectors), with the live
   * state of every node. Agent and Deploy nodes find their runs by nodeId; Approval nodes by their step.
   */
  function graphModel(run) {
    const f = run.flow, g = f.workflow.graph;
    curCustom = f.custom || {};
    const steps = f.workflow.steps || [];
    const minX = Math.min(...g.nodes.map((n) => n.x)), minY = Math.min(...g.nodes.map((n) => n.y));
    const SX = COLW / 200, SY = ROWH / 150; // editor grid → this canvas
    const passed = (stepIdx) => f.phases.some((p) => p.step > stepIdx) || (f.done && !f.note);
    // Branches a Decision did not take: their steps are skipped (same rule as the server's isSkipped).
    const off = new Set(f.offEdges || []);
    const skipMemo = new Map();
    const skipped = (id) => { if (skipMemo.has(id)) return skipMemo.get(id); const ins = g.incoming?.[id] || g.edges.filter((e) => e.to === id).map((e) => e.from); const r = Boolean(off.size) && ins.length > 0 && g.nodes.find((x) => x.id === id)?.type !== 'trigger' && ins.every((from) => off.has(`${from}>${id}`) || skipped(from)); skipMemo.set(id, r); return r; };
    const nodes = g.nodes.map((n) => {
      const p = { x: PAD + (n.x - minX) * SX, y: TOP + 14 + (n.y - minY) * SY };
      if (n.type === 'trigger') return { ...trigger(run), key: `g-${n.id}`, p };
      if (n.type === 'approval') {
        const idx = steps.findIndex((st) => st.gate && (st.nodeIds || []).includes(n.id));
        const waiting = f.awaiting && idx >= 0 && (f.awaiting.step ?? -1) > idx && !passed(idx);
        const st = idx >= 0 && passed(idx) ? 'done' : waiting ? 'input' : 'queued';
        return { key: `g-${n.id}`, kind: st === 'queued' ? 'ghost' : 'approval', icon: '⏸', name: 'Approval', status: st, color: 'var(--accent)', p,
          sub: st === 'done' ? 'approved' : waiting ? 'needs your OK' : 'pauses for your OK', needs: waiting ? 'needs your OK' : '',
          tip: waiting ? 'Waiting for you: click to continue' : 'Approval: the workflow pauses here until you click Continue',
          sel: waiting || st === 'done' ? { key: `g-${n.id}`, kind: 'approval', title: 'Approval', icon: '⏸', stageIds: [], waiting } : null };
      }
      const all = f.stages.filter((s) => s.nodeId === n.id);
      const live = all.filter((s) => !s.supersededBy);
      const cur = live.at(-1);
      const isDeploy = n.type === 'deploy';
      const dep = isDeploy ? f.workflow.deploys?.[n.target] || {} : null;
      const awaitingMe = f.awaiting?.items?.some((i) => i.nodeId === n.id);
      if (!cur) {
        const meta = isDeploy ? { icon: '🚀', name: 'Deploy' } : n.type === 'decision' ? { icon: '🔀', name: n.label || 'Decision' } : metaOf(n.agent);
        if (skipped(n.id)) return { key: `g-${n.id}`, kind: 'ghost', icon: meta.icon, name: meta.name, p, color: 'var(--faint)', status: 'queued', sub: 'skipped: branch not taken', needs: '', tip: `${meta.name}: skipped (a decision took another branch)`, sel: null };
        return { key: `g-${n.id}`, kind: 'ghost', icon: meta.icon, name: meta.name, p, color: isDeploy ? '#0b827c' : 'var(--faint)',
          status: awaitingMe ? 'next' : 'queued', sub: isDeploy ? dep.name || 'deployment' : awaitingMe ? 'waits for Continue' : '',
          needs: awaitingMe && f.awaiting.approval ? 'needs your OK' : '',
          tip: `${meta.name}${isDeploy ? `: ${dep.name || ''}` : ''}: ${awaitingMe ? (f.awaiting.approval ? 'waits for your OK to deploy' : 'waits for your Continue') : 'not started yet'}`,
          sel: awaitingMe ? { key: `g-${n.id}`, kind: 'approval', title: f.awaiting.approval || meta.name, icon: meta.icon, stageIds: [], waiting: true } : null };
      }
      const base = agentNode(cur);
      const runsN = live.filter((s) => s.agent !== 'integrator').length;
      return { ...base, key: `g-${n.id}`, p, kind: isDeploy ? 'deploy' : 'agent',
        name: isDeploy ? 'Deploy' : base.name, sub: isDeploy ? dep.name || base.sub : base.sub || (runsN > 1 ? `${runsN} runs` : ''),
        meta: runsN > 1 && !isDeploy ? `${runsN} runs · ${base.meta}` : base.meta, retries: all.length - live.length,
        sel: { key: `g-${n.id}`, kind: isDeploy ? 'deploy' : 'agent', title: isDeploy ? `Deploy: ${dep.name || ''}` : base.name, icon: base.icon,
          stageIds: all.map((s) => s.id), deployIds: (run.deploys || []).filter((d) => all.some((s) => s.id === d.stage)).map((d) => d.id) } };
    });
    const byId = new Map(g.nodes.map((n, i) => [n.id, nodes[i]]));
    const es = [];
    const mid = NODE / 2;
    for (const e of g.edges) {
      const a = byId.get(e.from), b = byId.get(e.to);
      if (!a || !b) continue;
      es.push({ d: curve(a.p.x + NODE + 6, a.p.y + mid, b.p.x - 6, b.p.y + mid), st: edgeState(a, b), arrow: true, gate: b.kind === 'approval' || b.status === 'next' });
    }
    // the result, after the last nodes
    const sinks = g.nodes.filter((n) => !g.edges.some((e) => e.from === n.id)).map((n) => byId.get(n.id));
    const maxX = Math.max(...nodes.map((n) => n.p.x));
    const end = { key: 'end', kind: 'end', icon: f.done ? (f.note ? '⚠️' : '🏁') : '⚑', name: f.done ? (f.note ? 'Open problems' : 'Complete') : 'Result',
      sub: f.done ? f.note || `${f.loops} fix loop${f.loops === 1 ? '' : 's'}` : 'not yet', status: f.done ? (f.note ? 'failed' : 'done') : 'queued', tip: f.note || '',
      p: { x: maxX + COLW, y: sinks.reduce((a, n) => a + n.p.y, 0) / Math.max(1, sinks.length) } };
    for (const s of sinks) es.push({ d: curve(s.p.x + NODE + 6, s.p.y + mid, end.p.x - 6, end.p.y + mid), st: edgeState(s, end), arrow: true });
    nodes.push(end);
    return { nodes, es, end };
  }

  /** Manual deploy nodes after the result node (both canvas kinds). */
  function addDeploys(run, nodes, es, end) {
    const deps = manualDeploys(run);
    deps.forEach((d, i) => {
      d.p = { x: end.p.x + COLW, y: end.p.y + (i - (deps.length - 1) / 2) * ROWH };
      nodes.push(d);
      es.push({ d: curve(end.p.x + NODE + 6, end.p.y + NODE / 2, d.p.x - 6, d.p.y + NODE / 2), st: d.status === 'running' ? 'active' : d.status === 'queued' ? 'idle' : 'done', arrow: true });
    });
  }

  function layout(cols) {
    const tallest = Math.max(...cols.map((c) => c.nodes.length));
    const h = tallest * ROWH;
    const pos = new Map();
    cols.forEach((c, ci) => {
      const x = PAD + ci * COLW;
      const top = TOP + (h - c.nodes.length * ROWH) / 2;
      c.x = x; c.top = top;
      c.nodes.forEach((n, ri) => pos.set(n.key, { x, y: top + ri * ROWH + (ROWH - NODE) / 2 - 14 }));
    });
    return { pos, w: PAD * 2 + (cols.length - 1) * COLW + NODE, h: TOP + h + 10 };
  }

  const curve = (x1, y1, x2, y2) => { const dx = Math.max(30, (x2 - x1) / 2); return `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`; };
  const edgeState = (a, b) => (b.status === 'running' || b.status === 'input' ? 'active' : b.kind !== 'ghost' && b.status !== 'queued' && a.status !== 'queued' ? 'done' : 'idle');

  function edges(cols, pos) {
    const out = [];
    const mid = NODE / 2;
    for (let i = 0; i + 1 < cols.length; i++) {
      const A = cols[i].nodes, B = cols[i + 1].nodes;
      const pa = (n) => pos.get(n.key), right = (n) => [pa(n).x + NODE + 6, pa(n).y + mid], left = (n) => [pa(n).x - 6, pa(n).y + mid];
      if (A.length > 1 && B.length > 1) { // many → many: meet in one junction so it stays readable
        const jx = (right(A[0])[0] + left(B[0])[0]) / 2;
        const ys = [...A, ...B].map((n) => pa(n).y + mid);
        const jy = (Math.min(...ys) + Math.max(...ys)) / 2;
        const st = B.some((b) => edgeState(A[0], b) === 'active') ? 'active' : B.every((b) => edgeState(A[0], b) === 'done') ? 'done' : 'idle';
        for (const a of A) out.push({ d: curve(...right(a), jx, jy), st: a.status === 'done' ? 'done' : st });
        for (const b of B) out.push({ d: curve(jx, jy, ...left(b)), st: edgeState(A[0], b), arrow: true });
        out.push({ dot: [jx, jy], st });
      } else {
        for (const a of A) for (const b of B) out.push({ d: curve(...right(a), ...left(b)), st: edgeState(a, b), arrow: true, gate: cols[i + 1].gate });
      }
    }
    return out;
  }

  const BADGE = { done: '✓', failed: '!', interrupted: '!', stopped: '■', input: '?' };

  function nodeHtml(n, p, sel) {
    const shape = n.kind === 'trigger' ? ' trigger' : n.kind === 'end' ? ' end' : n.kind === 'deploy' ? ' deploy' : n.kind === 'approval' ? ' approval' : '';
    const badge = n.status === 'running' ? '<span class="fc-badge run"><span class="mini-spin"></span></span>' : BADGE[n.status] ? `<span class="fc-badge ${esc(n.status)}">${BADGE[n.status]}</span>` : '';
    const click = Boolean(n.sel);
    return `<div class="fc-node st-${esc(n.status)}${shape}${n.kind === 'ghost' ? ' ghost' : ''}${click ? ' clickable' : ''}${sel ? ' sel' : ''}" ${click ? `data-sel="${esc(n.sel.key)}" tabindex="0" role="button" aria-label="${esc(`Open log: ${n.name}${n.sub ? ` · ${n.sub}` : ''}`)}"` : ''}
      style="left:${p.x}px;top:${p.y}px;--c:${n.color || 'var(--accent)'}" title="${esc(n.tip || n.name)}">
      <div class="fc-box"><span class="fc-ico" aria-hidden="true">${esc(n.icon)}</span>${badge}
        ${n.retries ? `<span class="fc-retry" title="Retried ${n.retries}×">↻${n.retries}</span>` : ''}
        ${n.kind !== 'trigger' ? '<i class="fc-h in"></i>' : ''}${n.kind !== 'end' ? '<i class="fc-h out"></i>' : ''}</div>
      <div class="fc-label"><b>${esc(n.name)}</b>${n.verdict ? ` <span class="fc-verdict ${n.good ? 'good' : 'bad'}">${esc(String(n.verdict).replace('_', ' '))}</span>` : ''}</div>
      ${n.sub ? `<div class="fc-sub${n.status === 'input' ? ' ask' : ''}">${esc(n.sub)}</div>` : ''}
      ${n.activity ? `<div class="fc-act">${esc(n.activity)}</div>` : n.meta && (n.kind === 'agent' || n.kind === 'deploy') && n.status !== 'input' ? `<div class="fc-meta">${esc(n.meta)}</div>` : ''}
    </div>`;
  }

  function apply(el, v) {
    const world = el.querySelector('.fc-world');
    if (world) world.style.transform = `translate(${v.x}px,${v.y}px) scale(${v.k})`;
    el.style.backgroundPosition = `${v.x}px ${v.y}px`;
    el.style.backgroundSize = `${20 * v.k}px ${20 * v.k}px`;
    const z = el.querySelector('.fc-zoom'); if (z) z.textContent = `${Math.round(v.k * 100)}%`;
  }

  function fit(el, v) {
    const W = el.clientWidth, H = el.clientHeight;
    if (!W || !H || !v.size) return false;
    const k = Math.min(1.1, Math.max(0.5, Math.min((W - 24) / v.size.w, (H - 34) / v.size.h)));
    v.k = k; v.x = (W - v.size.w * k) / 2; v.y = Math.max(4, (H - 30 - v.size.h * k) / 2);
    apply(el, v);
    return true;
  }

  function zoomAt(el, v, factor, cx, cy) {
    const k = Math.min(2, Math.max(0.3, v.k * factor));
    v.x = cx - ((cx - v.x) * k) / v.k; v.y = cy - ((cy - v.y) * k) / v.k; v.k = k; v.touched = true;
    apply(el, v);
  }

  function bind(el, v, onSelect) {
    if (el.dataset.fcBound) return;
    el.dataset.fcBound = '1';
    let drag = null;
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('.fc-node.clickable, .fc-ctl')) return;
      drag = { sx: e.clientX, sy: e.clientY, x: v.x, y: v.y };
      el.setPointerCapture(e.pointerId); el.classList.add('panning');
    });
    el.addEventListener('pointermove', (e) => { if (!drag) return; v.x = drag.x + e.clientX - drag.sx; v.y = drag.y + e.clientY - drag.sy; v.touched = true; apply(el, v); });
    const end = () => { drag = null; el.classList.remove('panning'); };
    el.addEventListener('pointerup', end); el.addEventListener('pointercancel', end);
    el.addEventListener('wheel', (e) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey) zoomAt(el, v, e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX - r.left, e.clientY - r.top);
      else { v.x -= e.shiftKey ? e.deltaY : e.deltaX; v.y -= e.shiftKey ? 0 : e.deltaY; v.touched = true; apply(el, v); }
    }, { passive: false });
    el.addEventListener('click', (e) => {
      const ctl = e.target.closest('.fc-ctl');
      if (ctl) {
        const W = el.clientWidth / 2, H = el.clientHeight / 2;
        if (ctl.dataset.z === 'in') zoomAt(el, v, 1.2, W, H);
        else if (ctl.dataset.z === 'out') zoomAt(el, v, 1 / 1.2, W, H);
        else { v.touched = false; fit(el, v); }
        return;
      }
      const n = e.target.closest('.fc-node.clickable');
      if (n) v.onSelect?.(v.selMap?.get(n.dataset.sel) || null);
    });
    el.addEventListener('keydown', (e) => {
      const n = e.target.closest?.('.fc-node.clickable');
      if (n && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); v.onSelect?.(v.selMap?.get(n.dataset.sel) || null); }
    });
    // Fit again when the canvas gets its size (it may render while hidden) or the window is resized.
    if ('ResizeObserver' in window) new ResizeObserver(() => { if (!v.touched || v.needsFit) v.needsFit = !fit(el, v); }).observe(el);
  }

  /**
   * Render (or update) the canvas of one chat into `el`.
   * opts: { selected: selection key|null, onSelect(sel) } where sel = { key, kind, title, icon, stageIds, deployIds, waiting }.
   */
  function render(el, run, opts = {}) {
    let v = views.get(el);
    if (!v) { v = { x: 0, y: 0, k: 1, touched: false }; views.set(el, v); }
    v.onSelect = opts.onSelect;
    const graph = run.flow?.workflow?.graph?.nodes?.length ? graphModel(run) : null;
    let cols = [], all, es;
    if (graph) {
      all = graph.nodes; es = graph.es;
      addDeploys(run, all, es, graph.end);
    } else {
      cols = columns(run);
      const { pos } = layout(cols);
      es = edges(cols, pos);
      all = cols.flatMap((c) => c.nodes);
      for (const n of all) n.p = pos.get(n.key);
      addDeploys(run, all, es, all.find((n) => n.key === 'end'));
    }
    const w = Math.max(...all.map((n) => n.p.x)) + NODE + PAD;
    const h = Math.max(...all.map((n) => n.p.y)) + NODE + 50;
    v.size = { w, h };
    v.selMap = new Map(all.filter((n) => n.sel).map((n) => [n.sel.key, n.sel]));
    const sig = `${run.id}|${graph ? 'g' : cols.map((c) => c.nodes.length).join(',')}|${all.length}`;
    const html = `<div class="fc-world" style="width:${w}px;height:${h}px">
      <svg class="fc-edges" width="${w}" height="${h}" aria-hidden="true"><defs>
        ${['idle', 'done', 'active'].map((s) => `<marker id="fc-arrow-${s}" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" class="fc-arrow ${s}"/></marker>`).join('')}</defs>
        ${es.map((e) => (e.dot ? `<circle cx="${e.dot[0]}" cy="${e.dot[1]}" r="4.5" class="fc-junction ${e.st}"/>` : `<path d="${e.d}" class="fc-edge ${e.st}${e.gate ? ' gate' : ''}"${e.arrow ? ` marker-end="url(#fc-arrow-${e.st})"` : ''}/>`)).join('')}
      </svg>
      ${cols.map((c) => `<div class="fc-col-label${c.gate ? ' gate' : ''}" style="left:${c.x + NODE / 2}px;top:${Math.max(4, c.top + (ROWH - NODE) / 2 - 34)}px">${esc(c.label)}${c.nodes.length > 1 && !c.gate ? ` <span>×${c.nodes.length}</span>` : ''}</div>`).join('')}
      ${all.map((n) => nodeHtml(n, n.p, opts.selected && n.sel?.key === opts.selected)).join('')}
    </div>
    <div class="fc-ctls" role="toolbar" aria-label="Canvas zoom">
      <button type="button" class="fc-ctl" data-z="fit" title="Zoom to fit">⤢</button>
      <button type="button" class="fc-ctl" data-z="in" title="Zoom in (Ctrl + wheel)">+</button>
      <button type="button" class="fc-ctl" data-z="out" title="Zoom out">−</button>
      <span class="fc-zoom"></span>
    </div>
    ${graph ? `<div class="fc-title" title="This chat runs the workflow as it was when the chat started">⚡ Workflow <b>${esc(run.flow.workflow.name)}</b>${run.flow.done ? "" : run.status === "running" ? " · running" : run.flow.awaiting ? " · waiting for you" : ""}</div>` : ""}
    <div class="fc-legend" aria-hidden="true"><span class="lg done"></span>ran <span class="lg active"></span>running <span class="lg idle"></span>next</div>`;
    if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; }
    el.classList.add('fc-canvas');
    el.classList.toggle('fc-short', new Set(all.map((n) => Math.round(n.p.y))).size === 1);
    bind(el, v, opts.onSelect);
    if (sig !== v.sig) { v.sig = sig; v.touched = false; }
    if (!v.touched) v.needsFit = !fit(el, v); else apply(el, v);
  }

  window.FlowModel = { columns, trigger };
  /** The current selection info of a node key (fresh status after an update). */
  const selection = (el, key) => views.get(el)?.selMap?.get(key) || null;
  window.FlowCanvas = { render, selection };
})();
