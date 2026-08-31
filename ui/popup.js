import { addDays, isoDate, formatHours } from '../src/plan.js';
import { formatWorkItems } from '../src/workitems.js';
import { BUILD } from '../src/version.js';

const $ = (id) => document.getElementById(id);
const send = (type, payload = {}) =>
  chrome.runtime.sendMessage({ type, ...payload }).then((r) => {
    if (!r?.ok) throw new Error(r?.error || 'Extension error');
    return r.data;
  });

// `anchor` is the selected day — the popup always works one day at a time.
let state = {
  anchor: isoDate(new Date()), plan: [], skip: new Set(),
  projectName: '', jobName: '', targetSeconds: 8 * 3600, workItem: '',
};

function currentRange() {
  return { from: state.anchor, to: state.anchor };
}

function rangeLabel() {
  const weekday = new Date(state.anchor + 'T00:00:00')
    .toLocaleDateString(undefined, { weekday: 'short' });
  const today = isoDate(new Date());
  const suffix = state.anchor === today ? ' · today' : '';
  return `${weekday} ${state.anchor}${suffix}`;
}

function renderStatus(status) {
  const el = $('status');
  // The open-in-Zoho flow drives the real form, so a recorded Zoho template
  // is not required here — only Tempo credentials are.
  if (!status.tempoReady) {
    el.innerHTML = '<span class="pill warn">open Tempo tab</span>';
    el.title = status.tempoStale
      ? 'The captured Tempo token has expired — reload your Tempo tab.'
      : 'Open your Tempo tab so the extension can pick up its auth header.';
  } else {
    el.innerHTML = '<span class="pill ok">ready</span>';
    el.title = '';
  }
}

function renderPlan() {
  const host = $('plan');
  if (!state.plan.length) {
    host.innerHTML = '<div class="empty">No Tempo worklogs for this day.</div>';
    $('summary').innerHTML = '';
    $('openZoho').disabled = true;
    return;
  }

  const rows = state.plan.map((day) => {
    const dayTotal = day.entries.reduce((s, e) => s + e.planned, 0);
    const weekday = new Date(day.date + 'T00:00:00')
      .toLocaleDateString(undefined, { weekday: 'short' });
    const skipped = state.skip.has(day.date);
    const entries = day.entries.map((e) => `
      <tr style="opacity:${skipped ? 0.4 : 1}">
        <td><code>${e.issueKey}</code></td>
        <td class="muted" title="${escapeHtml(e.issueSummary)}">${escapeHtml(trim(e.issueSummary, 28))}</td>
        <td class="num muted">${formatHours(e.seconds)}</td>
        <td class="num"><strong>${formatHours(e.planned)}</strong></td>
      </tr>`).join('');

    return `
      <tr class="day-head">
        <td colspan="2">
          <label style="display:flex;gap:6px;align-items:center;font-weight:600;margin:0">
            <input type="checkbox" data-date="${day.date}" ${skipped ? '' : 'checked'}>
            ${weekday} ${day.date}
          </label>
        </td>
        <td class="num muted">${formatHours(day.trackedSeconds)}</td>
        <td class="num">${formatHours(dayTotal)}</td>
      </tr>${entries}`;
  }).join('');

  host.innerHTML = `<table>
    <thead><tr><th>Issue</th><th>Summary</th><th class="num">Tempo</th><th class="num">Share</th></tr></thead>
    <tbody>${rows}</tbody></table>`;

  host.querySelectorAll('input[type=checkbox]').forEach((cb) => {
    cb.addEventListener('change', () => {
      if (cb.checked) state.skip.delete(cb.dataset.date);
      else state.skip.add(cb.dataset.date);
      renderPlan();
    });
  });

  renderSummary();
}

function selectedDays() {
  return state.plan.filter((d) => !state.skip.has(d.date));
}

function renderSummary() {
  const days = selectedDays();
  const host = $('summary');
  if (!days.length) {
    host.innerHTML = '<div class="muted">No day selected.</div>';
    $('openZoho').disabled = true;
    return;
  }

  const day = days[0];
  const keys = day.entries.map((e) => e.issueKey);
  state.workItem = formatWorkItems(keys, { compress: true });

  host.innerHTML = `
    <div><span class="k">Date</span><span class="v">${day.date}</span></div>
    <div><span class="k">Project</span><span class="v">${escapeHtml(state.projectName)}</span></div>
    <div><span class="k">Job</span><span class="v">${escapeHtml(state.jobName)}</span></div>
    <div><span class="k">Hours</span><span class="v">${formatHours(state.targetSeconds)}</span></div>
    <div><span class="k">Work item</span><span class="v">${escapeHtml(state.workItem)}</span></div>`;

  $('openZoho').disabled = false;
  $('openZoho').textContent = `Open ${day.date} in Zoho`;
}

const trim = (s, n) => (s && s.length > n ? s.slice(0, n - 1) + '…' : s || '');
const escapeHtml = (s) => String(s || '').replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function log(msg, bad = false) {
  const div = document.createElement('div');
  if (bad) div.className = 'bad';
  div.textContent = msg;
  $('log').prepend(div);
}

async function loadRange() {
  const range = currentRange();
  $('range').textContent = rangeLabel();
  $('plan').innerHTML = '<div class="empty">Loading day…</div>';
  $('openZoho').disabled = true;
  try {
    const { plan } = await send('preview', range);
    state.plan = plan;
    state.skip = new Set();
    renderPlan();
  } catch (e) {
    $('plan').innerHTML = `<div class="empty" style="color:var(--err)">${escapeHtml(e.message)}</div>`;
  }
}

/** Move the selected day by `days` and reload. */
function step(days) {
  state.anchor = addDays(state.anchor, days);
  loadRange();
}

$('prev').onclick = () => step(-1);
$('next').onclick = () => step(1);
$('today').onclick = () => { state.anchor = isoDate(new Date()); loadRange(); };
$('settings').onclick = () => chrome.runtime.openOptionsPage();

const FIELD_LABELS = {
  date: 'date', project: 'project', job: 'job', hours: 'hours', workItem: 'work item',
};

function renderReport({ date, workItem, report }) {
  const filled = report.filled || {};
  const done = Object.keys(FIELD_LABELS).filter((k) => filled[k]);
  const missing = Object.keys(FIELD_LABELS).filter((k) => !filled[k]);

  $('log').innerHTML = '';
  log(`Last run — ${date}:`);
  if (done.length) {
    log(`Filled ${done.map((k) => FIELD_LABELS[k]).join(', ')}. Nothing was saved — press Save in Zoho.`);
  }
  if (missing.length) log(`Not filled: ${missing.map((k) => FIELD_LABELS[k]).join(', ')}.`, true);
  for (const note of report.notes || []) log(note, true);
  if (!done.length && workItem) log(`Work item to paste: ${workItem}`);
}

/**
 * Watch the worker's progress through storage rather than trusting a reply.
 * The popup is closed the moment the Zoho tab is focused, and a service worker
 * can be torn down mid-flight, so neither the response nor this poll is
 * guaranteed to arrive — whichever gets there first wins.
 */
async function followProgress(date, deadlineMs = 20000) {
  const started = Date.now();
  let lastStep = '';
  while (Date.now() - started < deadlineMs) {
    // One round-trip each, in parallel: polling them in sequence doubled the
    // delay before a finished run showed up.
    const [report, step] = await Promise.all([
      send('lastReport').catch(() => null),
      send('currentStep').catch(() => null),
    ]);
    if (report && report.at >= started - 1000) {
      renderReport(report);
      await send('clearBadge').catch(() => {});
      return true;
    }
    if (step && step.step !== lastStep) {
      lastStep = step.step;
      log(`… ${step.step}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  log(`Gave up waiting after ${deadlineMs / 1000}s — last step: ${lastStep || 'none'}.`, true);
  log('Open chrome://extensions → "service worker" for the full log.', true);
  return false;
}

$('openZoho').onclick = async () => {
  const day = selectedDays()[0];
  if (!day) return;
  $('openZoho').disabled = true;
  $('log').innerHTML = '';
  log('Opening Zoho…');

  // Not awaited: the reply usually dies with the popup when the Zoho tab is
  // focused, so progress is followed through storage. The rejection is still
  // reported — swallowing it hides the only useful error we get.
  try {
    // The worker acknowledges at once and runs the job detached, so this
    // resolves immediately; the outcome arrives through storage.
    await send('openInZoho', {
      date: day.date,
      issueKeys: day.entries.map((e) => e.issueKey),
    });
  } catch (e) {
    if (!/message port closed|Receiving end does not exist/i.test(e.message)) {
      log(`openInZoho: ${e.message}`, true);
    }
  }

  await followProgress(day.date);
  $('openZoho').disabled = false;
};

async function checkBuild() {
  $('build').textContent = BUILD;
  const pong = await send('ping').catch(() => null);
  if (pong?.build === BUILD) {
    if (!pong.handlers?.includes('openInZoho')) {
      log('This worker has no openInZoho handler — the build stamp matches but the code does not.', true);
      return false;
    }
    return true;
  }
  $('log').innerHTML = '';
  log(pong
    ? `Stale service worker: popup is ${BUILD}, worker is ${pong.build}.`
    : 'The service worker did not answer.', true);
  log('Reload the extension at chrome://extensions (⟳ on its card), then reopen this popup.', true);
  return false;
}

(async function init() {
  if (!(await checkBuild())) {
    $('openZoho').disabled = true;
    return;
  }
  const status = await send('status');
  renderStatus(status);
  const cfg = status.config;
  state.projectName = cfg.zoho.projectName;
  state.jobName = cfg.zoho.jobName;
  state.targetSeconds = Math.round(cfg.targetHoursPerDay * 3600);
  await loadRange();

  const last = await send('lastReport').catch(() => null);
  if (last) {
    renderReport(last);
    await send('clearBadge').catch(() => {});
  }
})();
