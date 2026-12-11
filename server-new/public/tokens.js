// AGENTOVIX v3: token optimization in the browser.
// Prompt optimizer (story -> planner-style plan + compact prompt), its run-log card, run badge, Story tab,
// Settings section, per-project token-optimizer skill, Usage savings. Loaded after app.js and uses its helpers
// ($, $$, esc, md, api, post, toast, fail, state, ...). All untrusted text goes through esc() or textContent.

const TOK = { ctrl: null, result: null, startedAt: 0, timer: null, stale: false, savings: null, savingsAt: 0, savingsKey: '' };
const estTokens = (s) => Math.ceil(String(s || '').length / 4);
const fmtTok = (n) => Math.round(Number(n) || 0).toLocaleString();
const tokCfg = () => state.cfg?.tokens || null;
const reviewIsDefault = () => tokCfg()?.promptOptimizer?.interactive === 'review';
const OPT_TIMEOUT_MS = 60000; // the server gives the model 45 s, then falls back to local cleanup
const arr = (a) => (Array.isArray(a) ? a.filter((x) => x != null && String(x).trim()).map(String) : []);

// ---------- shared plan rendering ----------
function planSectionsHtml(plan, { compact = false } = {}) {
  const p = plan || {};
  const steps = arr(p.steps), acc = arr(p.acceptance), files = arr(p.files), out = arr(p.outOfScope), asm = arr(p.assumptions), qs = arr(p.questions);
  const parts = [];
  if (qs.length) {
    parts.push(`<div class="plan-q" role="note"><div class="plan-q-h"><span class="ask-ico" aria-hidden="true">?</span><b>${qs.length === 1 ? 'Open question' : `${qs.length} open questions`}</b>
      <span class="muted">${compact ? '' : 'Answer in the prompt below, or the agents will use their best judgement.'}</span></div>
      <ul>${qs.map((q) => `<li>${esc(q)}</li>`).join('')}</ul></div>`);
  }
  const main = [];
  if (steps.length) main.push(`<section class="plan-sec"><h3>Steps <span class="plan-n">${steps.length}</span></h3><ol class="plan-steps">${steps.map((s) => `<li><span>${esc(s)}</span></li>`).join('')}</ol></section>`);
  if (acc.length) main.push(`<section class="plan-sec"><h3>Acceptance criteria <span class="plan-n">${acc.length}</span></h3><ul class="plan-check">${acc.map((s) => `<li><span class="pc-box" aria-hidden="true"></span><span>${esc(s)}</span></li>`).join('')}</ul></section>`);
  if (main.length) parts.push(`<div class="plan-grid">${main.join('')}</div>`);
  const side = [];
  if (files.length) side.push(`<section class="plan-sec"><h3>Files</h3><div class="plan-files">${files.map((f) => `<code title="${esc(f)}">${esc(f)}</code>`).join('')}</div></section>`);
  if (out.length) side.push(`<section class="plan-sec"><h3>Out of scope</h3><ul class="plan-out">${out.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></section>`);
  if (asm.length) side.push(`<section class="plan-sec"><h3>Assumptions</h3><ul class="plan-asm">${asm.map((s) => `<li>${esc(s)}</li>`).join('')}</ul></section>`);
  if (side.length) parts.push(`<div class="plan-grid side n${side.length}">${side.join('')}</div>`);
  return parts.join('');
}
const sourceBadge = (source, model) => (source === 'ai'
  ? `<span class="badge opt-src ai" title="Plan drafted by ${esc(model || 'a small model')} (no tools, no repo access)">AI${model ? ` · ${esc(model)}` : ''}</span>`
  : '<span class="badge opt-src local" title="Deterministic cleanup only (no tokens spent): whitespace, duplicates, quoted replies, signatures">Local cleanup</span>');

/** "≈ 820 → 310 tokens (−62%) × 5 agents ≈ 2 550 tokens saved" with a before/after bar. */
function meterHtml(before, after, agents) {
  before = Number(before) || 0; after = Number(after) || 0; agents = Math.max(1, Number(agents) || 1);
  const saved = Math.max(0, before - after), pct = before ? Math.round((saved / before) * 100) : 0;
  const grew = after > before;
  const w = before ? Math.max(3, Math.min(100, (after / Math.max(before, after)) * 100)) : 100;
  return `<div class="tok-meter${grew ? ' grew' : ''}">
    <div class="tm-line">
      <span class="tm-num"><span class="muted">≈</span> <s class="tm-before">${fmtTok(before)}</s> <span class="tm-arrow" aria-hidden="true">→</span> <b class="tm-after">${fmtTok(after)}</b> tokens</span>
      <span class="tm-pct">${grew ? `+${Math.round(((after - before) / Math.max(1, before)) * 100)}%` : `−${pct}%`}</span>
      <span class="tm-x" title="How many agent prompts include the story in this mode">× ${agents} agent${agents === 1 ? '' : 's'}</span>
      <span class="spacer"></span>
      <span class="tm-saved">${grew ? 'no savings: the plan added detail' : `≈ ${fmtTok(saved * agents)} tokens saved`}</span>
    </div>
    <div class="tm-bar" aria-hidden="true"><span class="tm-full"></span><span class="tm-fill" style="width:${w}%"></span></div>
  </div>`;
}

// ---------- new story: buttons + Ctrl+Enter ----------
function tokSyncStoryButtons() {
  const btn = $('#optimizeBtn'), start = $('#storyForm button[type=submit]');
  if (!btn || !start) return;
  // The server optimizes every prompt into a plan by default now: no separate "Optimize & review" step here.
  btn.classList.add('hidden');
  const review = false;
  btn.classList.toggle('primary', review); btn.classList.toggle('secondary', !review);
  start.classList.toggle('primary', !review); start.classList.toggle('secondary', review);
  // optimize first, then start: the primary action leads
  if (review && btn.nextElementSibling !== start) start.before(btn);
  if (!review && start.nextElementSibling !== btn) start.after(btn);
  $('#storyTip').textContent = review ? 'Tip: Ctrl+Enter optimizes the story and shows the plan · Ctrl+Shift+Enter starts with the text as typed.' : 'Tip: press Ctrl+Enter to start.';
}
function tokStoryCtrlEnter(e) {
  return false; // Ctrl+Enter always starts: the optimized plan is made by the server
  // eslint-disable-next-line no-unreachable
  if (!tokCfg() || !reviewIsDefault() || e.shiftKey) return false;
  e.preventDefault();
  if (TOK.result && !TOK.stale && !$('#planCard').classList.contains('hidden')) { $('#planPrompt')?.focus(); return true; }
  runOptimize();
  return true;
}
$('#optimizeBtn').addEventListener('click', () => runOptimize());
$('#storyForm').story.addEventListener('input', () => {
  if (!TOK.result || $('#planCard').classList.contains('hidden') || TOK.stale) return;
  TOK.stale = true;
  $('#planCard').classList.add('stale');
  $('#planStale')?.classList.remove('hidden');
});

function tokResetPlan() {
  if (TOK.ctrl) TOK.ctrl.abort();
  TOK.ctrl = null; TOK.result = null; TOK.stale = false;
  clearInterval(TOK.timer);
  const c = $('#planCard');
  c.className = 'card narrow plan-card hidden'; c.innerHTML = '';
  setStoryBusy(false);
}
function setStoryBusy(busy) {
  $('#optimizeBtn').disabled = busy;
  $('#optimizeBtn').classList.toggle('busy', busy);
  $('#optimizeBtn').innerHTML = busy ? '<span class="mini-spin"></span> Optimizing…' : '<span aria-hidden="true">🪄</span> Optimize &amp; review';
}

// ---------- optimize ----------
async function runOptimize() {
  const f = $('#storyForm');
  if (!f.story.value.trim()) { f.story.reportValidity(); f.story.focus(); return; }
  if (TOK.ctrl) TOK.ctrl.abort();
  const ctrl = new AbortController(); TOK.ctrl = ctrl; TOK.result = null; TOK.stale = false;
  const story = f.story.value;
  const pid = $('#storyProject').value;
  renderLoading(story);
  setStoryBusy(true);
  const timeout = setTimeout(() => ctrl.abort('timeout'), OPT_TIMEOUT_MS);
  try {
    const r = await api('/api/prompt/optimize', { method: 'POST', signal: ctrl.signal, body: JSON.stringify({
      story, projectId: pid === ANY_FOLDER ? undefined : pid, action: actionOf($('#storyActions')), mode: f.mode.disabled ? 'direct' : f.mode.value, flow: readFlowOpts($('.flow-opts', f)) }) });
    if (TOK.ctrl !== ctrl) return;
    if (!r || typeof r !== 'object' || !r.optimized) throw new Error('The optimizer returned an unexpected answer.');
    TOK.result = r;
    renderPlan(r);
  } catch (err) {
    if (TOK.ctrl !== ctrl) return; // replaced or cancelled by the user
    renderOptError(ctrl.signal.aborted ? 'The optimizer took too long.' : err.status === 404 ? 'This server has no prompt optimizer yet.' : err.message);
  } finally {
    clearTimeout(timeout);
    if (TOK.ctrl === ctrl) { TOK.ctrl = null; setStoryBusy(false); clearInterval(TOK.timer); }
  }
}

function showCard(cls, html) {
  const c = $('#planCard');
  c.className = `card narrow plan-card ${cls}`;
  c.innerHTML = html;
  requestAnimationFrame(() => c.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' }));
  return c;
}

function renderLoading(story) {
  const model = tokCfg()?.promptOptimizer?.model || 'haiku';
  const c = showCard('loading', `
    <div class="plan-head">
      <span class="plan-ico working" aria-hidden="true">🪄</span>
      <div class="grow"><div class="plan-kicker">Prompt optimizer</div><h2 class="plan-title">Turning your story into a plan…</h2>
        <div class="muted plan-sub">≈ ${fmtTok(estTokens(story))} tokens in · one short call to <b>${esc(model)}</b>, no tools, no repo access · <span id="optElapsed">0 s</span></div></div>
    </div>
    <div class="opt-progress" role="progressbar" aria-label="Optimizing" aria-valuemin="0" aria-valuemax="100"><span id="optBar"></span></div>
    <ol class="opt-stages" id="optStages">
      <li class="done"><span class="os-dot"></span>Local cleanup <span class="muted">· whitespace, duplicates, quoted replies, signatures (free)</span></li>
      <li class="active"><span class="os-dot"></span>Drafting the plan <span class="muted">· goal, steps, acceptance criteria, files</span></li>
      <li><span class="os-dot"></span>Compact prompt for the agents</li>
    </ol>
    <div class="plan-skel" aria-hidden="true"><i style="width:62%"></i><i style="width:88%"></i><i style="width:74%"></i><i style="width:80%"></i><i style="width:46%"></i></div>
    <div class="plan-actions">
      <button type="button" class="secondary" data-act="skip" title="Stop optimizing and start the chat with the story exactly as typed">Skip, use original</button>
      <button type="button" class="ghost" data-act="cancel">Cancel</button>
      <span class="muted plan-wait">Usually 5–20 s. After 45 s the server falls back to the free local cleanup.</span>
    </div>`);
  c.onclick = (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    if (b.dataset.act === 'cancel') { tokResetPlan(); $('#storyForm').story.focus(); }
    if (b.dataset.act === 'skip') { tokResetPlan(); createStoryRun($('#storyForm')); }
  };
  TOK.startedAt = Date.now();
  clearInterval(TOK.timer);
  const tick = () => {
    const s = (Date.now() - TOK.startedAt) / 1000;
    const el = $('#optElapsed'); if (!el) return clearInterval(TOK.timer);
    el.textContent = `${Math.floor(s)} s`;
    const pct = Math.min(96, 100 * (1 - Math.exp(-s / 14))); // eases towards the end, never claims "done"
    $('#optBar').style.width = `${pct}%`;
    $('.opt-progress').setAttribute('aria-valuenow', String(Math.round(pct)));
    const li = $$('#optStages li');
    if (s > 9 && li[2] && !li[2].classList.contains('active')) { li[1].className = 'done'; li[2].className = 'active'; }
  };
  tick(); TOK.timer = setInterval(tick, 250);
}

function renderOptError(msg) {
  const c = showCard('error', `
    <div class="plan-head"><span class="plan-ico err" aria-hidden="true">!</span>
      <div class="grow"><div class="plan-kicker">Prompt optimizer</div><h2 class="plan-title">Couldn't optimize this story</h2>
      <div class="muted plan-sub">${esc(/[.!?]$/.test(String(msg).trim()) ? String(msg).trim() : String(msg).trim() + ".")} Nothing was sent to any agent. You can start with your story as written.</div></div></div>
    <div class="plan-actions">
      <button type="button" class="primary" data-act="orig">Start with original</button>
      <button type="button" class="secondary" data-act="retry">Try again</button>
      <button type="button" class="ghost" data-act="close">Close</button>
    </div>`);
  c.onclick = (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    if (b.dataset.act === 'orig') createStoryRun($('#storyForm'));
    if (b.dataset.act === 'retry') runOptimize();
    if (b.dataset.act === 'close') { tokResetPlan(); $('#storyForm').story.focus(); }
  };
}

function renderPlan(r) {
  const plan = r.plan || {};
  const before = r.original?.tokens ?? estTokens(r.original?.text), after = r.optimized?.tokens ?? estTokens(r.optimized?.text);
  const sections = planSectionsHtml(plan);
  const model = r.source === 'ai' ? (tokCfg()?.promptOptimizer?.model || '') : '';
  const title = plan.title || 'Your story, cleaned up';
  const c = showCard(r.source === 'ai' ? 'ready' : 'ready local', `
    <div class="plan-head">
      <span class="plan-ico" aria-hidden="true">🪄</span>
      <div class="grow"><div class="plan-kicker">${r.source === 'ai' ? 'Optimized plan' : 'Cleaned-up story'} <span class="muted">· review before any agent starts</span></div>
        <h2 class="plan-title">${esc(title)}</h2></div>
      ${sourceBadge(r.source, model)}
      <button type="button" class="icon-btn plan-x" data-act="close" title="Close the plan (keeps your story)" aria-label="Close the plan">✕</button>
    </div>
    ${meterHtml(before, after, r.agentsMultiplier)}
    ${r.note ? `<p class="callout warn plan-note">${esc(r.note)}</p>` : ''}
    <p class="callout warn plan-stale hidden" id="planStale">You changed the story after this plan was made. <button type="button" class="small" data-act="reopt">Re-optimize</button></p>
    ${plan.goal ? `<div class="plan-goal"><span class="plan-label">Goal</span><p>${esc(plan.goal)}</p>${plan.context ? `<p class="plan-ctx">${esc(plan.context)}</p>` : ''}</div>` : ''}
    ${sections || (r.source !== 'ai' ? '<p class="plan-empty muted">Local cleanup only: no plan was drafted. The cleaned-up prompt below is what the agents would read.</p>' : '')}
    <div class="plan-prompt">
      <div class="pp-head"><label for="planPrompt"><b>Prompt for the agents</b></label><span class="muted" id="ppCount">≈ ${fmtTok(after)} tokens</span><span class="spacer"></span>
        <button type="button" class="ghost small" data-act="edit" aria-pressed="false">Edit</button></div>
      <textarea id="planPrompt" rows="8" readonly spellcheck="true"></textarea>
    </div>
    <details class="plan-orig"><summary>Original story <span class="muted">· ≈ ${fmtTok(before)} tokens</span></summary><pre></pre></details>
    <div class="plan-actions">
      <button type="button" class="primary" data-act="start">Start with ${r.source === 'ai' ? 'optimized' : 'cleaned-up'} prompt</button>
      <button type="button" class="secondary" data-act="orig" title="Start with your story exactly as typed">Use original</button>
      <button type="button" class="ghost" data-act="reopt" title="Run the optimizer again on the current story">↻ Re-optimize</button>
      <span class="muted plan-wait">Ctrl+Enter in the prompt starts</span>
    </div>`);
  const ta = $('#planPrompt', c);
  ta.value = r.optimized?.text || '';
  $('.plan-orig pre', c).textContent = r.original?.text ?? $('#storyForm').story.value;
  ta.style.height = `${Math.min(360, Math.max(140, ta.scrollHeight + 4))}px`;
  ta.addEventListener('input', () => {
    const n = estTokens(ta.value);
    $('#ppCount').textContent = `≈ ${fmtTok(n)} tokens · edited`;
    const m = c.querySelector('.tok-meter'); if (m) m.outerHTML = meterHtml(before, n, r.agentsMultiplier);
  });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); startOptimized(); } });
  c.onclick = (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    const act = b.dataset.act;
    if (act === 'close') { tokResetPlan(); $('#storyForm').story.focus(); }
    if (act === 'reopt') runOptimize();
    if (act === 'orig') createStoryRun($('#storyForm'));
    if (act === 'start') startOptimized();
    if (act === 'edit') {
      const editing = ta.readOnly;
      ta.readOnly = !editing; b.textContent = editing ? 'Done' : 'Edit'; b.setAttribute('aria-pressed', String(editing));
      c.classList.toggle('editing', editing);
      if (editing) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
    }
  };
}

async function startOptimized() {
  const r = TOK.result; if (!r) return;
  const f = $('#storyForm');
  const text = ($('#planPrompt')?.value || '').trim();
  if (!text) { toast('The optimized prompt is empty. Edit it, or use the original.', true); return; }
  if (TOK.stale && !confirm('You changed the story after this plan was made. Start with the plan anyway?')) return;
  const btn = $('#planCard button[data-act=start]'); if (btn) btn.disabled = true;
  const ok = await createStoryRun(f, { story: text, promptOpt: {
    original: r.original?.text ?? f.story.value, plan: r.plan || {}, source: r.source === 'ai' ? 'ai' : 'local',
    originalTokens: r.original?.tokens ?? estTokens(f.story.value), optimizedTokens: estTokens(text) }, ...(r.plan?.title ? { title: String(r.plan.title).slice(0, 100) } : {}) });
  if (!ok && btn) btn.disabled = false;
}

// ---------- run log card ----------
function tokRenderOptCard(ev) {
  const plan = ev.plan || {};
  const before = Number(ev.originalTokens) || estTokens(ev.original), after = Number(ev.optimizedTokens) || estTokens(ev.optimized);
  const pct = Number.isFinite(Number(ev.savedPct)) ? Number(ev.savedPct) : before ? Math.round((1 - after / before) * 100) : 0;
  const sections = planSectionsHtml(plan, { compact: true });
  const card = document.createElement('div');
  card.className = 'ev opt-card';
  if (ev.stage) card.dataset.stage = ev.stage;
  card.innerHTML = `<div class="chg-head"><span class="opt-ico" aria-hidden="true">🪄</span><b>Prompt optimizer</b>${sourceBadge(ev.source)}
      <span class="opt-tm">≈ ${fmtTok(before)} → <b>${fmtTok(after)}</b> tokens <span class="tm-pct">${pct >= 0 ? `−${pct}` : `+${-pct}`}%</span></span>
      <span class="spacer"></span>
      ${sections ? '<button type="button" class="small ghost" data-act="plan" aria-expanded="false">Plan ▾</button>' : ''}
      <button type="button" class="small ghost" data-act="cmp" aria-expanded="false">Original vs optimized ▾</button></div>
    ${plan.title || plan.goal ? `<div class="opt-goal">${plan.title ? `<b>${esc(plan.title)}</b>` : ''}${plan.goal ? `<span>${esc(plan.goal)}</span>` : ''}</div>` : ''}
    ${ev.note ? `<div class="opt-note">${esc(ev.note)}</div>` : ''}
    <div class="opt-plan hidden">${sections}</div>
    <div class="opt-cmp hidden"><div class="cmp-col"><div class="cmp-h">Optimized <span class="muted">· sent to the agents · ≈ ${fmtTok(after)}</span></div><pre></pre></div>
      <div class="cmp-col orig"><div class="cmp-h">Original <span class="muted">· ≈ ${fmtTok(before)}</span></div><pre></pre></div></div>`;
  const pres = $$('.opt-cmp pre', card);
  pres[0].textContent = String(ev.optimized ?? ''); pres[1].textContent = String(ev.original ?? '');
  card.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    const box = $(b.dataset.act === 'plan' ? '.opt-plan' : '.opt-cmp', card);
    const open = box.classList.toggle('hidden') === false;
    b.textContent = (b.dataset.act === 'plan' ? 'Plan' : 'Original vs optimized') + (open ? ' ▴' : ' ▾');
    b.setAttribute('aria-expanded', String(open));
  });
  append(card, ev.ts);
}

// ---------- run header badge + Story tab ----------
function tokRunBadge(run) {
  const o = run?.promptOpt;
  if (!o) return '';
  const pct = Number(o.savedPct) || 0;
  return `<button type="button" class="badge opt-badge" data-tok-story title="Story optimized${o.source === 'ai' ? ' by the prompt optimizer' : ' (local cleanup)'}: ≈ ${fmtTok(o.originalTokens)} → ${fmtTok(o.optimizedTokens)} tokens. Click to compare.">🪄 Prompt ${pct >= 0 ? '−' : '+'}${Math.abs(pct)}%</button>`;
}
for (const box of ['#runMeta', '#runInfo']) $(box)?.addEventListener('click', (e) => { if (e.target.closest('[data-tok-story]')) selectTab('story'); });

function tokRenderStory(run) {
  const orig = run?.originalStory;
  const show = typeof orig === 'string' && orig.trim() && orig !== run.story;
  $('#storyCols').classList.toggle('two', Boolean(show));
  $('#storyOrigCol').classList.toggle('hidden', !show);
  $('#storyOptHead').classList.toggle('hidden', !show);
  if (!show) return;
  const o = run.promptOpt || {};
  $('#storyOptHead').innerHTML = `<b>🪄 Optimized</b><span class="muted">sent to the agents · ≈ ${fmtTok(o.optimizedTokens ?? estTokens(run.story))} tokens</span>${o.source ? sourceBadge(o.source) : ''}`;
  $('#storyOrigHead').innerHTML = `<b>Original</b><span class="muted">as received · ≈ ${fmtTok(o.originalTokens ?? estTokens(orig))} tokens</span>`;
  $('#storyOrig').textContent = orig;
}

// ---------- ticket / batch dialogs ----------
function tokDefaultCheckbox(f) {
  const box = f?.optimizePrompt; if (!box) return;
  const c = tokCfg();
  box.closest('label').classList.toggle('hidden', !c);
  box.checked = Boolean(c && (c.promptOptimizer?.interactive === 'review' || c.promptOptimizer?.automated === 'auto'));
}

// ---------- settings ----------
function tokFillSettings(c) {
  const f = $('#settingsForm'), t = c.tokens;
  $('#tokUnsupported').classList.toggle('hidden', Boolean(t));
  for (const el of $$('#tokSettings input, #tokSettings select')) el.disabled = !t;
  if (!t) return;
  f.tk_optimizer.checked = t.optimizer !== false;
  f.tk_interactive.value = t.promptOptimizer?.interactive === 'off' ? 'off' : 'review';
  f.tk_automated.value = t.promptOptimizer?.automated === 'off' ? 'off' : 'auto';
  f.tk_model.value = t.promptOptimizer?.model || '';
  f.tk_economy.checked = Boolean(t.economy);
  f.tk_lightModel.value = t.lightModel || '';
  syncEconomy();
}
function syncEconomy() { $('#tokSettings .tok-light').classList.toggle('is-disabled', !$('#settingsForm').tk_economy.checked); }
$('#settingsForm').tk_economy.addEventListener('change', syncEconomy);
function tokReadSettings() {
  if (!state.cfg?.tokens) return {};
  const f = $('#settingsForm');
  return { tokens: { optimizer: f.tk_optimizer.checked,
    promptOptimizer: { interactive: f.tk_interactive.value, automated: f.tk_automated.value, model: f.tk_model.value.trim() || 'haiku' },
    economy: f.tk_economy.checked, lightModel: f.tk_lightModel.value.trim() } };
}

// ---------- projects: token-optimizer skill ----------
function tokSkillLine(p) {
  const s = p.tokenSkill;
  if (!s || typeof s !== 'object') return '';
  const id = esc(p.id);
  const state_ = !s.installed ? '<span class="ts-state off">not installed</span>' : s.current ? '<span class="ts-state ok">installed ✓</span>' : '<span class="ts-state old" title="The repo has an older or locally modified copy">update available</span>';
  const btn = !s.installed ? `<button type="button" class="small" data-act="tokskill" data-id="${id}">Install</button>`
    : !s.current ? `<button type="button" class="small ghost" data-act="tokskill" data-id="${id}">Update</button>` : '';
  return `<div class="tok-skill-line" title="Installs .claude/skills/token-optimizer/SKILL.md into the repo, so Claude Code sessions outside this app follow the same token rules"><span aria-hidden="true">🪄</span><span>Token-optimizer skill:</span>${state_}${btn}</div>`;
}
async function tokInstallSkill(p, btn) {
  const label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Installing…';
  try {
    let r = await post(`/api/projects/${encodeURIComponent(p.id)}/token-skill`, {});
    if (r.kept && confirm(`${p.name} has its own modified token-optimizer skill. Replace it with the built-in version?`)) r = await post(`/api/projects/${encodeURIComponent(p.id)}/token-skill`, { overwrite: true });
    toast(r.kept ? 'Kept the project\'s own copy of the skill' : r.updated ? `Token-optimizer skill updated in ${p.name}` : `Token-optimizer skill installed in ${p.name}`);
    state.cfg = await api('/api/config');
    renderProjects();
  } catch (e) { fail(e); btn.disabled = false; btn.textContent = label; }
}

// ---------- usage: savings ----------
async function tokRenderSavings() {
  telRender(); // the usage report below refreshes with the Usage view
  const box = $('#savingsBox');
  const draw = (s) => {
    if (!s) { box.classList.add('hidden'); return; }
    const tile = (k, v, sub, t = '') => `<div class="sv-stat" title="${esc(t)}"><div class="k">${k}</div><div class="v">${v}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
    box.classList.remove('hidden');
    box.innerHTML = `<div class="sv-head"><span class="opt-ico" aria-hidden="true">🪄</span><b>Saved by optimization</b><span class="muted">${currentProject() ? esc(currentProject().name) : 'all projects'} · estimate: tokens removed from each story × agents that read it</span></div>
      <div class="sv-stats">${tile('Prompt tokens saved', `≈ ${fmtNum(s.promptTokensSaved)}`, '', fmtFull(s.promptTokensSaved))}
      ${tile('Optimized chats', fmtFull(s.runs))}</div>`;
  };
  const key = state.projectFilter && currentProject() ? state.projectFilter : '';
  if (TOK.savings !== null && key === TOK.savingsKey) draw(TOK.savings);
  if (key === TOK.savingsKey && Date.now() - TOK.savingsAt < 10000) return;
  TOK.savingsAt = Date.now(); TOK.savingsKey = key;
  let s = null;
  try { s = await api(`/api/usage/savings${key ? `?project=${encodeURIComponent(key)}` : ''}`); } catch { s = null; }
  if (key !== TOK.savingsKey) return; // the project filter changed while it loaded
  TOK.savings = s;
  draw(s);
}

// The config may already be loaded (app.js init awaits it); sync once now and again when it arrives.
tokSyncStoryButtons();

// ---------- usage: telemetry report ----------
// Driven by GET /api/telemetry. app.js renderUsage() calls tokRenderSavings() on every refresh of the Usage view;
// that call also renders this report (fetching again only when the filters change or the data is older than 15 s).
const TEL = { range: '30d', from: '', to: '', project: null, user: '', chat: '', chatLabel: '', tab: 'byUser', sort: { key: 'tokens', dir: -1 },
  data: null, key: '', at: 0, loading: null, globalProject: undefined, wired: false };
const TEL_TABS = [['byUser', 'Users'], ['byProject', 'Projects'], ['byChat', 'Chats'], ['byAgent', 'Agents'], ['byModel', 'Models'],
  ['byWorkflow', 'Workflows'], ['bySource', 'Sources'], ['byKind', 'Kinds'], ['byTool', 'Tools']];
const TEL_COLS = [ // [field, header, format, title]
  ['label', 'Name'], ['chats', 'Chats', 'int'], ['turns', 'Turns', 'int'], ['input', 'Input', 'tok'], ['output', 'Output', 'tok'],
  ['cacheRead', 'Cache read', 'tok'], ['cacheWrite', 'Cache write', 'tok'], ['cacheHitPct', 'Cache hit', 'pct', 'Share of input served from the prompt cache'],
  ['tokens', 'Tokens', 'tok', 'Input + output + cache read + cache write'], ['minutes', 'Minutes', 'min', 'Agent wall-clock time'], ['toolCalls', 'Tool calls', 'int'],
  ['files', 'Files', 'int', 'Files changed'], ['add', '+ / −', 'diff', 'Lines added / removed'], ['errors', 'Errors', 'int'], ['topModel', 'Top model', 'text']];
const TOOL_COLS = [['tool', 'Tool'], ['calls', 'Calls', 'int']];
const telNum = (n) => { n = Number(n) || 0; const a = Math.abs(n);
  return a >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : a >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : a >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)); };
const telMin = (m) => { m = Number(m) || 0; return m >= 60 ? `${Math.floor(m / 60)}h ${Math.round(m % 60)}m` : `${m.toFixed(m < 10 ? 1 : 0)}m`; };
const telFull = (n) => (Number(n) || 0).toLocaleString();
function telFmt(kind, row, f) {
  const v = row[f];
  if (kind === 'int') return telFull(v);
  if (kind === 'tok') return `<span title="${telFull(v)}">${telNum(v)}</span>`;
  if (kind === 'pct') return `${Math.round(Number(v) || 0)}%`;
  if (kind === 'min') return telMin(v);
  if (kind === 'diff') return `<span class="tel-add">+${telNum(row.add)}</span> <span class="tel-del">−${telNum(row.del)}</span>`;
  return esc(v ?? '');
}

// date range -> [fromMs, toMs] in local time ('' = open end)
const telDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const telIso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function telBounds() {
  const now = new Date(), today = telDay(now), day = 864e5;
  switch (TEL.range) {
    case 'today': return [today.getTime(), ''];
    case '7d': return [today.getTime() - 6 * day, ''];
    case '30d': return [today.getTime() - 29 * day, ''];
    case 'month': return [new Date(now.getFullYear(), now.getMonth(), 1).getTime(), ''];
    case 'custom': {
      const f = TEL.from ? new Date(`${TEL.from}T00:00:00`).getTime() : NaN;
      const t = TEL.to ? new Date(`${TEL.to}T00:00:00`).getTime() + day - 1 : NaN;
      return [Number.isFinite(f) ? f : '', Number.isFinite(t) ? t : ''];
    }
    default: return ['', ''];
  }
}
function telQuery() {
  const [from, to] = telBounds(), q = new URLSearchParams();
  if (from !== '') q.set('from', String(from));
  if (to !== '') q.set('to', String(to));
  if (TEL.project) q.set('project', TEL.project);
  if (TEL.user) q.set('user', TEL.user);
  if (TEL.chat) q.set('chat', TEL.chat);
  return q.toString();
}

function telWire() {
  if (TEL.wired || !$('#telFilters')) return;
  TEL.wired = true;
  $('#telRange').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-range]'); if (!b) return;
    TEL.range = b.dataset.range;
    for (const x of $$('#telRange button')) x.classList.toggle('on', x === b);
    $('#telCustom').classList.toggle('hidden', TEL.range !== 'custom');
    if (TEL.range === 'custom' && !TEL.from && !TEL.to) {
      const t = new Date();
      $('#telTo').value = TEL.to = telIso(t);
      $('#telFrom').value = TEL.from = telIso(new Date(t.getTime() - 29 * 864e5));
    }
    telRender(true);
  });
  for (const id of ['#telFrom', '#telTo']) $(id).addEventListener('change', () => { TEL.from = $('#telFrom').value; TEL.to = $('#telTo').value; telRender(true); });
  $('#telProject').addEventListener('change', (e) => { TEL.project = e.target.value; telRender(true); });
  $('#telUser').addEventListener('change', (e) => { TEL.user = e.target.value; telRender(true); });
  $('#telRefresh').addEventListener('click', () => telRender(true));
  $('#telChatChip').addEventListener('click', (e) => { if (e.target.closest('[data-act=clearchat]')) { TEL.chat = ''; TEL.chatLabel = ''; telRender(true); } });
  $('#telTabs').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-tab]'); if (!b) return;
    TEL.tab = b.dataset.tab;
    TEL.sort = TEL.tab === 'byTool' ? { key: 'calls', dir: -1 } : { key: 'tokens', dir: -1 };
    telDraw();
  });
  $('#telTableWrap').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (th) {
      const k = th.dataset.sort;
      TEL.sort = TEL.sort.key === k ? { key: k, dir: -TEL.sort.dir } : { key: k, dir: ['label', 'tool', 'topModel'].includes(k) ? 1 : -1 };
      telDraw();
      $(`#telTableWrap th[data-sort="${k}"]`)?.focus();
      return;
    }
    const f = e.target.closest('[data-filter]'); if (!f) return;
    e.preventDefault();
    const v = f.dataset.value;
    if (f.dataset.filter === 'chat') { TEL.chat = v; TEL.chatLabel = f.dataset.label || v; }
    if (f.dataset.filter === 'project') TEL.project = v;
    if (f.dataset.filter === 'user') TEL.user = v;
    telRender(true);
  });
  $('#telTableWrap').addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('th[data-sort]')) { e.preventDefault(); e.target.click(); }
  });
}

function telFillSelects(d) {
  const ps = $('#telProject'), us = $('#telUser');
  const plist = projects();
  const pval = TEL.project || '';
  ps.innerHTML = '<option value="">All projects</option>' + plist.map((p) => `<option value="${esc(p.id)}">${esc(p.name || p.id)}</option>`).join('') +
    (pval && !plist.some((p) => p.id === pval) ? `<option value="${esc(pval)}">${esc(pval)}</option>` : '');
  ps.value = pval;
  const users = [...new Set([...(Array.isArray(d?.users) ? d.users : []), ...(TEL.user ? [TEL.user] : [])].map(String))].sort((a, b) => a.localeCompare(b));
  us.innerHTML = '<option value="">All users</option>' + users.map((u) => `<option value="${esc(u)}">${esc(u)}</option>`).join('');
  us.value = TEL.user;
  $('#telChatChip').innerHTML = TEL.chat ? `<span class="tel-chip" title="${esc(TEL.chatLabel || TEL.chat)}"><span class="tel-chip-t">Chat: <b>${esc(TEL.chatLabel || TEL.chat)}</b></span>` +
    '<button type="button" class="tel-chip-x" data-act="clearchat" aria-label="Clear the chat filter" title="Clear the chat filter">✕</button></span>' : '';
}

/** Fetch (when needed) and draw. force: the filters changed or Refresh was clicked. */
// ---------- Claude plan and limits (GET /api/usage/claude) ----------
const CL = { at: 0, loading: false, data: null };
const LIMIT_NAMES = { five_hour: ['Current session', '5-hour window'], seven_day: ['Weekly', 'all models, 7 days'], seven_day_opus: ['Weekly · Opus', '7 days'], seven_day_sonnet: ['Weekly · Sonnet', '7 days'] };
function fmtReset(t) {
  if (!t) return '';
  const d = new Date(t), mins = Math.round((t - Date.now()) / 60000);
  if (mins <= 0) return 'reset since';
  const rel = mins < 60 ? `${mins} min` : mins < 48 * 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${Math.round(mins / 1440)} days`;
  return `resets in ${rel} (${d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })})`;
}
function drawClaudePlan() {
  const box = $('#claudePlanCard');
  if (!box) return;
  const d = CL.data;
  if (!d) { box.innerHTML = `<div class="cp-head"><h2>Claude plan &amp; limits</h2><span class="muted">${CL.loading ? '<span class="mini-spin"></span> Loading…' : 'Not available.'}</span></div>`; return; }
  const plan = d.plan, lim = d.limits;
  const wins = Object.entries(lim?.windows || {});
  const bar = ([name, w]) => {
    const [label, sub] = LIMIT_NAMES[name] || [name.replace(/_/g, ' '), ''];
    const pct = w.utilization === null ? null : Math.round(w.utilization * 100);
    const tone = pct === null ? '' : pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : 'ok';
    return `<div class="cp-limit ${tone}">
      <div class="cp-lh"><b>${esc(label)}</b>${sub ? `<span class="muted">${esc(sub)}</span>` : ''}<span class="spacer"></span><b class="cp-pct">${pct === null ? '–' : `${pct}% used`}</b></div>
      <div class="cp-bar" role="meter" aria-label="${esc(label)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct ?? 0}"><span style="width:${Math.min(100, pct ?? 0)}%"></span></div>
      <div class="cp-sub muted">${esc(fmtReset(w.resetsAt))}${w.status && w.status !== 'allowed' ? ` · <b class="cp-st">${esc(w.status.replace(/_/g, ' '))}</b>` : ''}</div></div>`;
  };
  box.innerHTML = `<div class="cp-head"><h2>Claude plan &amp; limits</h2>
      <span class="cp-plan" title="${esc(plan?.tier || '')}">${esc(plan?.label || 'Plan unknown')}</span>
      ${lim?.usingOverage ? '<span class="badge warn">using extra usage</span>' : ''}
      <span class="spacer"></span>
      <span class="muted cp-at">${lim?.at ? `as of ${esc(typeof fmtAgo === 'function' ? fmtAgo(lim.at) : new Date(lim.at).toLocaleString())} · from the last agent run` : ''}</span></div>
    ${wins.length ? `<div class="cp-limits">${wins.map(bar).join('')}</div>`
      : '<p class="muted cp-empty">No limit report yet. Claude Code reports your 5-hour and weekly usage with every run: start a chat and it shows up here.</p>'}`;
}
async function loadClaudePlan(force = false) {
  if (CL.loading || (!force && Date.now() - CL.at < 30000)) { drawClaudePlan(); return; }
  CL.loading = true; drawClaudePlan();
  try { CL.data = await api('/api/usage/claude'); CL.at = Date.now(); } catch { /* keep the last value */ } finally { CL.loading = false; drawClaudePlan(); }
}

async function telRender(force = false) {
  if (!$('#telFilters')) return;
  telWire();
  loadClaudePlan(force);
  // follow the app-wide project switch: when it changes, the report's project filter follows it
  const gp = state.projectFilter && currentProject() ? state.projectFilter : '';
  if (TEL.globalProject !== gp) { TEL.globalProject = gp; TEL.project = gp; force = true; }
  const q = telQuery();
  $('#telCsv').href = `/api/telemetry.csv${q ? `?${q}` : ''}`;
  telFillSelects(TEL.data);
  if (TEL.data && TEL.key === q) telDraw();
  if (!force && TEL.key === q && Date.now() - TEL.at < 15000) return;
  if (TEL.loading === q) return;
  TEL.loading = q;
  $('#telStatus').textContent = 'Loading…';
  try {
    const d = await api(`/api/telemetry${q ? `?${q}` : ''}`);
    if (TEL.loading !== q) return; // the filters changed meanwhile
    TEL.data = d && typeof d === 'object' ? d : null; TEL.key = q; TEL.at = Date.now();
    $('#telStatus').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    telFillSelects(TEL.data);
    telDraw();
  } catch (err) {
    if (TEL.loading !== q) return;
    $('#telStatus').textContent = '';
    TEL.data = null; TEL.key = q; TEL.at = Date.now();
    $('#telTiles').innerHTML = `<div class="empty tel-empty">${err.status === 404 ? 'This server has no usage telemetry yet.' : `Couldn't load usage: ${esc(err.message)}`}</div>`;
    $('#telChartCard').classList.add('hidden'); $('#telBreakCard').classList.add('hidden');
  } finally { if (TEL.loading === q) TEL.loading = null; }
}

function telDraw() {
  const d = TEL.data;
  const empty = !d || !d.total || !(Number(d.records) > 0);
  $('#telChartCard').classList.toggle('hidden', empty);
  $('#telBreakCard').classList.toggle('hidden', empty);
  if (empty) {
    const filtered = TEL.range !== 'all' || TEL.project || TEL.user || TEL.chat;
    $('#telTiles').innerHTML = `<div class="empty tel-empty"><b>No usage recorded${filtered ? ' for these filters' : ' yet'}.</b><br>
      ${filtered ? 'Try a wider date range, or clear the project, user or chat filter.' : 'Start a chat: every turn, decision and agent run is recorded here with its tokens, tools and files.'}</div>`;
    return;
  }
  telTiles(d.total);
  telEffort(d);
  telChart(Array.isArray(d.byDay) ? d.byDay : []);
  telTable(d);
}

function telTiles(t) {
  const tile = (k, v, sub = '', title = '') => `<div class="tile" title="${esc(title)}"><div class="k">${k}</div><div class="v">${v}</div>${sub ? `<div class="tel-sub">${sub}</div>` : ''}</div>`;
  $('#telTiles').innerHTML =
    tile('Tokens', telNum(t.tokens), `in ${telNum(t.input)} · out ${telNum(t.output)}<br>cache read ${telNum(t.cacheRead)} · write ${telNum(t.cacheWrite)}`,
      `${telFull(t.tokens)} tokens: input ${telFull(t.input)}, output ${telFull(t.output)}, cache read ${telFull(t.cacheRead)}, cache write ${telFull(t.cacheWrite)}`) +
    tile('Cache hit', `${Math.round(Number(t.cacheHitPct) || 0)}%`, 'of input served from cache') +
    tile('Chats', telFull(t.chats), `${telFull(t.turns)} turns · ${telFull(t.records)} records`) +
    tile('Agent time', telMin(t.minutes), `${telFull(t.toolCalls)} tool calls`, `${(Number(t.minutes) || 0).toFixed(1)} minutes`) +
    tile('Files changed', telFull(t.files), `<span class="tel-add">+${telNum(t.add)}</span> <span class="tel-del">−${telNum(t.del)}</span> lines`) +
    tile('Errors', telFull(t.errors), `${telFull(t.fixLoops)} fix loop${Number(t.fixLoops) === 1 ? '' : 's'}`) +
    (t.topModel ? tile('Top model', `<span class="tel-topmodel">${esc(t.topModel)}</span>`) : '');
}

function telChart(days) {
  // one slot per day from the start of the range to its end (or first..last record for "All"), idle days empty
  const byKey = new Map(days.map((x) => [String(x.key), x]));
  const keys = [...byKey.keys()].filter((k) => /^\d{4}-\d{2}-\d{2}$/.test(k)).sort();
  const [bf, bt] = telBounds();
  let start = keys[0] ? new Date(`${keys[0]}T00:00:00`) : null;
  let end = keys.length ? new Date(`${keys[keys.length - 1]}T00:00:00`) : null;
  if (bf !== '') start = telDay(new Date(bf));
  if (TEL.range !== 'all') end = telDay(bt !== '' ? new Date(bt) : new Date());
  const list = [];
  if (start && end && end >= start && end - start <= 400 * 864e5) for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) list.push(telIso(d));
  else list.push(...keys);
  if (!list.length) { $('#telChart').innerHTML = '<div class="empty small">No days in range.</div>'; $('#telChartSub').textContent = ''; return; }
  const h2 = $('#telChartCard h2'); if (h2) h2.textContent = 'Tokens per day';
  const rows = list.map((k) => byKey.get(k) || { key: k, tokens: 0, turns: 0, chats: 0 });
  const max = Math.max(...rows.map((r) => Number(r.tokens) || 0), 0);
  $('#telChartSub').textContent = `${rows.length} day${rows.length === 1 ? '' : 's'} · peak ${telNum(max)} tokens`;
  const fmtD = (k) => new Date(`${k}T00:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' });
  // HTML bars (not a stretched SVG) so the rounded tops and the 2px gaps stay crisp at any width
  const bars = rows.map((r) => {
    const c = Number(r.tokens) || 0, h = max ? (c / max) * 100 : 0;
    const tip = `${fmtD(r.key)}: ${telNum(c)} tokens · ${telFull(r.turns)} turns · ${telFull(r.chats)} chats`;
    return `<div class="tel-col" title="${esc(tip)}" aria-label="${esc(tip)}" role="img"><i style="height:${c > 0 ? `max(2px, ${h.toFixed(2)}%)` : '0'}"></i></div>`;
  }).join('');
  const n = rows.length, labels = n <= 1 ? [0] : [...new Set([0, Math.floor((n - 1) / 2), n - 1])];
  $('#telChart').innerHTML = `<div class="tel-plot"><span class="tel-ymax">${esc(telNum(max))}</span><div class="tel-bars${n > 60 ? ' dense' : ''}">${bars}</div></div>
    <div class="tel-xaxis">${labels.map((i) => `<span>${esc(fmtD(rows[i].key))}</span>`).join('')}</div>`;
}

function telTable(d) {
  $('#telTabs').innerHTML = TEL_TABS.map(([k, label]) => {
    const n = Array.isArray(d[k]) ? d[k].length : 0;
    return `<button type="button" class="tab${TEL.tab === k ? ' active' : ''}" role="tab" aria-selected="${TEL.tab === k}" data-tab="${k}">${label} <span class="tel-n">${n}</span></button>`;
  }).join('');
  const isTool = TEL.tab === 'byTool';
  const cols = isTool ? TOOL_COLS : TEL_COLS;
  const rows = (Array.isArray(d[TEL.tab]) ? d[TEL.tab] : []).filter((r) => r && typeof r === 'object').slice();
  const { key, dir } = TEL.sort;
  rows.sort((a, b) => {
    const x = a[key], y = b[key];
    if (typeof x === 'number' || typeof y === 'number') return ((Number(x) || 0) - (Number(y) || 0)) * dir;
    return String(x ?? '').localeCompare(String(y ?? ''), undefined, { numeric: true, sensitivity: 'base' }) * dir;
  });
  const metric = isTool ? 'calls' : 'tokens';
  const max = Math.max(0, ...rows.map((r) => Number(r[metric]) || 0));
  const head = cols.map(([f, h, kind, title]) => {
    const on = key === f, arrow = on ? (dir > 0 ? ' ▲' : ' ▼') : '';
    return `<th class="${kind && kind !== 'text' ? 'num' : ''}${on ? ' sorted' : ''}" data-sort="${f}" tabindex="0" aria-sort="${on ? (dir > 0 ? 'ascending' : 'descending') : 'none'}"${title ? ` title="${esc(title)}"` : ''}>${h}${arrow}</th>`;
  }).join('');
  const filterOf = { byUser: 'user', byProject: 'project', byChat: 'chat' }[TEL.tab];
  const body = rows.length ? rows.map((r) => {
    const label = String((isTool ? r.tool : r.label) || r.key || '—');
    const val = String(r.key ?? '');
    let name = esc(label);
    if (filterOf && val) {
      const active = (filterOf === 'chat' && TEL.chat === val) || (filterOf === 'project' && TEL.project === val) || (filterOf === 'user' && TEL.user === val);
      name = active ? `<b>${name}</b>` : `<a href="#" data-filter="${filterOf}" data-value="${esc(val)}" data-label="${esc(label)}" title="Filter the report to this ${filterOf}">${name}</a>`;
      if (filterOf === 'chat') name += ` <a class="tel-open" href="#/run/${encodeURIComponent(val)}" title="Open the chat" aria-label="Open the chat">↗</a>`;
    }
    const w = max ? ((Number(r[metric]) || 0) / max) * 100 : 0;
    const cells = cols.slice(1).map(([f, , kind]) => `<td class="${kind !== 'text' ? 'num' : 'tel-model'}">${telFmt(kind, r, f)}</td>`).join('');
    return `<tr><td class="tel-name"><div class="tel-label" title="${esc(label)}">${name}</div><div class="bar" style="width:${w.toFixed(1)}%"></div></td>${cells}</tr>`;
  }).join('') : `<tr><td colspan="${cols.length}" class="empty small">Nothing in this breakdown for these filters.</td></tr>`;
  $('#telTableWrap').innerHTML = `<table class="table tel-table${isTool ? ' tools' : ''}"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

// ---------- Human effort vs AI (framework rubric estimates vs the agents' real run time) ----------
// Human estimate = hours a skilled person would need without AI (each agent's estimated_manual_hours, framework rubric).
// With AI = the agents' run time + review time (the framework's review overhead: the share of the manual estimate a
// person still spends reviewing and testing AI work, default 30 %). Saved = human estimate - with AI.
const effH = (h) => (h >= 10 ? `${Math.round(h)} h` : h >= 1 ? `${Math.round(h * 10) / 10} h` : `${Math.round(h * 60)} min`);
function effRow(r, pct) {
  const human = Number(r.humanHours) || 0;
  const ai = (Number(r.aiMinutesEstimated) || 0) / 60;
  const review = human * (pct / 100);
  const withAi = ai + review;
  return { human, ai, review, withAi, saved: Math.max(0, human - withAi), faster: withAi > 0 ? human / withAi : null, rawFaster: ai > 0 ? human / ai : null, eff: human > 0 ? Math.max(0, (human - withAi) / human) : null };
}
function telEffort(d) {
  const card = $('#telEffCard');
  if (!card) return;
  const pct = Number.isFinite(d.reviewOverheadPct) ? d.reviewOverheadPct : 30;
  const has = (d.total?.estimates || 0) > 0;
  card.classList.remove('hidden');
  if (!has) {
    $('#telEffTiles').innerHTML = '<div class="empty tel-empty">No estimates yet. Finished agent steps will show here how much time AI saved.</div>';
    $('#telEffTable').innerHTML = ''; $('#telEffHint').textContent = '';
    return;
  }
  const t = effRow(d.total, pct);
  const x = (v) => (v ? `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10}×` : '–');
  const pc = (v) => (v === null ? '–' : `${Math.round(v * 100)}%`);
  const max = Math.max(t.human, t.withAi, 0.01);
  const w = (v) => `${Math.max(v > 0 ? 1.5 : 0, (v / max) * 100)}%`;
  // headline: time saved, then the two bars to compare
  $('#telEffTiles').innerHTML = `<div class="eff-hero">
      <div class="eff-head">
        <div class="eff-big"><span class="eff-big-v">${esc(effH(t.saved))}</span><span class="eff-big-k">saved</span></div>
        <div class="eff-stats">
          <span class="eff-stat good"><b>${esc(x(t.faster))}</b> faster</span>
          <span class="eff-stat"><b>${esc(pc(t.eff))}</b> less effort</span>
          <span class="eff-stat"><b>${d.total.estimates}</b> task step${d.total.estimates > 1 ? 's' : ''}</span>
        </div>
      </div>
      <div class="eff-compare">
        <div class="eff-line"><span class="eff-lbl">Without AI</span><span class="eff-track"><i class="h" style="width:${w(t.human)}"></i></span><span class="eff-val">${esc(effH(t.human))}</span></div>
        <div class="eff-line"><span class="eff-lbl">With AI</span><span class="eff-track"><i class="a" style="width:${w(t.ai)}" title="AI working: ${esc(effH(t.ai))}"></i><i class="r" style="width:${w(t.review)}" title="People reviewing: ${esc(effH(t.review))}"></i></span><span class="eff-val">${esc(effH(t.withAi))}</span></div>
        <div class="eff-legend"><span><i class="h"></i>A person alone</span><span><i class="a"></i>AI working · ${esc(effH(t.ai))}</span><span><i class="r"></i>People reviewing · ${esc(effH(t.review))}</span></div>
      </div>
    </div>`;
  // breakdown: one row per agent / workflow / chat / … with the same comparison
  const by = $('#telEffBy').value || 'byAgent';
  const rows = (d[by] || []).filter((r) => (r.estimates || 0) > 0).map((r) => ({ r, e: effRow(r, pct) }))
    .sort((a, b) => (by === 'byDay' ? b.r.key.localeCompare(a.r.key) : b.e.saved - a.e.saved));
  const rmax = Math.max(...rows.map((o) => o.e.human), 0.01);
  const rw = (v) => `${Math.max(v > 0 ? 1 : 0, (v / rmax) * 100)}%`;
  $('#telEffTable').innerHTML = rows.length ? `<tbody>${rows.map(({ r, e }) => `<tr class="eff-row">
      <td class="eff-name"><b title="${esc(r.label || r.key)}">${esc(r.label || r.key)}</b><small>${r.estimates} step${r.estimates > 1 ? 's' : ''}</small></td>
      <td class="eff-bars" title="Without AI ${esc(effH(e.human))} · with AI ${esc(effH(e.withAi))}">
        <span class="eff-track sm"><i class="h" style="width:${rw(e.human)}"></i></span>
        <span class="eff-track sm"><i class="a" style="width:${rw(e.ai)}"></i><i class="r" style="width:${rw(e.review)}"></i></span>
      </td>
      <td class="eff-nums"><span>${esc(effH(e.human))} → ${esc(effH(e.withAi))}</span></td>
      <td class="eff-save"><b>${esc(effH(e.saved))}</b><small>${esc(x(e.faster))} faster</small></td>
    </tr>`).join('')}</tbody>` : '';
  $('#telEffHint').innerHTML = `<details class="eff-how"><summary>How is this calculated?</summary>
    <p><b>Without AI</b>: how long each agent estimated the same work would take a skilled person, using the AI framework's fixed rubric.
    <b>With AI</b>: the agents' real working time plus review time for people (${pct}% of the estimate, set by <code>reviewOverheadPct</code> in the project's <code>ai-instructions/config/cost-config.json</code>).</p></details>`;
}
document.addEventListener('change', (e) => { if (e.target?.id === 'telEffBy' && typeof TEL !== 'undefined' && TEL.data) telEffort(TEL.data); });
