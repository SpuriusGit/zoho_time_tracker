import { ROLES, guessMapping, detectDateFormat, detectDurationFormat } from '../src/zoho.js';
import { isoDate } from '../src/plan.js';

const $ = (id) => document.getElementById(id);
const send = (type, payload = {}) =>
  chrome.runtime.sendMessage({ type, ...payload }).then((r) => {
    if (!r?.ok) throw new Error(r?.error || 'Extension error');
    return r.data;
  });

const escapeHtml = (s) => String(s ?? '').replace(/[&<>"]/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

let cfg = null;

async function refresh() {
  const status = await send('status');
  cfg = status.config;

  $('status').innerHTML = [
    line(status.zohoReady, 'Zoho request recorded',
      'Record one time log below so the extension knows what to send.'),
    line(status.tempoReady, 'Tempo credentials available',
      status.tempoStale
        ? 'The captured token has expired — reload your Tempo tab.'
        : 'Open your Tempo tab once (or set an API token below).'),
    line(Boolean(cfg.jira.accountId), 'Atlassian account resolved',
      'Resolved automatically the first time you load a week.'),
  ].join('');

  $('record').textContent = status.recording && !status.safeCapture
    ? 'Stop recording' : 'Start plain recording';
  $('safeCapture').textContent = status.safeCaptureArmed
    ? 'Disarm safe capture' : 'Arm safe capture';
  $('safeNote').classList.toggle('hidden', !status.safeCaptureArmed);
  $('recCount').textContent = status.recording
    ? `recording… ${status.recordedCount} request(s) captured`
    : `${status.recordedCount} request(s) captured`;

  $('hoursPerDay').value = cfg.targetHoursPerDay;
  $('rounding').value = String(cfg.roundToMinutes);
  $('jiraBase').value = cfg.jira.baseUrl;
  $('projectName').value = cfg.zoho.projectName;
  $('jobName').value = cfg.zoho.jobName;
  $('compressWorkItems').checked = cfg.compressWorkItems !== false;
  $('tempoToken').value = cfg.tempo.token;
  $('testDate').value = isoDate(new Date());

  renderRecorded(await send('getRecorded'));
  renderMapping();
  await renderTempoSeen();
}

async function renderTempoSeen() {
  const { seen, stats } = await send('tempoSeen');
  const host = $('tempoSeen');

  if (!stats.count) {
    host.innerHTML = `<p class="muted" style="color:var(--err)">
      Capture has never fired. The listeners are not running — open
      <code>chrome://extensions</code>, click <strong>service worker</strong> on this
      extension's card and check the console for load errors, then reload the extension.
    </p>`;
    $('tempoHint').textContent = '';
    return;
  }

  if (!seen.length) {
    host.innerHTML = `<p class="muted">Capture is live (${stats.count} request(s) seen)
      but nothing came from Tempo — reload your Tempo tab.</p>`;
    $('tempoHint').textContent = '';
    return;
  }
  const usable = seen.filter((e) => e.replayable);
  $('tempoHint').textContent = usable.length
    ? `${usable.length} replayable request(s) seen`
    : `No replayable token yet (${stats.count} request(s) observed)`;

  host.innerHTML = `<table>
    <thead><tr><th>Origin</th><th>Path</th><th>Method</th><th>Auth</th><th>Usable</th></tr></thead>
    <tbody>${seen.map((e) => `<tr>
      <td><code>${escapeHtml(e.origin)}</code></td>
      <td><code>${escapeHtml(e.path)}</code></td>
      <td>${escapeHtml(e.method)}</td>
      <td>${e.authScheme ? escapeHtml(e.authScheme) : '<span class="muted">none</span>'}</td>
      <td>${e.replayable ? '<span class="pill ok">yes</span>' : '<span class="muted">no</span>'}</td>
    </tr>`).join('')}</tbody></table>`;
}

function line(ok, okText, hint) {
  return `<div class="status-line">
    <span class="pill ${ok ? 'ok' : 'warn'}">${ok ? 'ok' : 'todo'}</span>
    <span>${okText}${ok ? '' : ` — <span class="muted">${hint}</span>`}</span>
  </div>`;
}

function renderRecorded(records) {
  const host = $('recorded');
  if (!records.length) {
    host.innerHTML = '<p class="muted">Nothing captured yet.</p>';
    return;
  }
  host.innerHTML = records.map((r, i) => {
    const keys = Object.keys(r.params);
    const isCurrent = cfg.zoho.template && cfg.zoho.template.url === r.url &&
      cfg.zoho.template.signature === r.signature;
    return `<div class="rec">
      <div class="row" style="justify-content:space-between;align-items:flex-start">
        <div style="flex:1;min-width:0">
          <div><strong>${r.method}</strong> <span class="url"><code>${escapeHtml(r.url)}</code></span>
            ${isCurrent ? '<span class="pill ok">template</span>' : ''}</div>
          <div class="params">${keys.length
            ? escapeHtml(keys.slice(0, 14).join(', ')) + (keys.length > 14 ? ` … (+${keys.length - 14})` : '')
            : '<em>no body params</em>'}</div>
        </div>
        <div class="row">
          ${r.method !== 'GET' ? `<button data-use="${i}">Use as time log</button>` : ''}
          ${r.method === 'GET' ? `<button data-list="${i}">Use as project list</button>` : ''}
        </div>
      </div>
    </div>`;
  }).join('');

  host.querySelectorAll('[data-use]').forEach((b) => {
    b.onclick = async () => {
      await send('useAsTemplate', { record: records[Number(b.dataset.use)] });
      await refresh();
    };
  });
  host.querySelectorAll('[data-list]').forEach((b) => {
    b.onclick = async () => {
      await send('useAsList', { record: records[Number(b.dataset.list)], which: 'project' });
      await refresh();
    };
  });
}

function renderMapping() {
  const tpl = cfg.zoho.template;
  $('mappingSection').classList.toggle('hidden', !tpl);
  $('testSection').classList.toggle('hidden', !tpl);
  if (!tpl) return;

  const mapping = Object.keys(cfg.zoho.mapping || {}).length
    ? cfg.zoho.mapping
    : guessMapping(tpl.params);

  $('templateInfo').innerHTML =
    `<strong>${tpl.method}</strong> <code>${escapeHtml(tpl.url)}</code> · body: ${tpl.bodyType}`;

  const rows = Object.entries(tpl.params).map(([name, value]) => {
    const role = mapping[name] || 'ignore';
    const opts = ROLES.map((r) =>
      `<option value="${r}" ${r === role ? 'selected' : ''}>${r}</option>`).join('');
    let hint = '';
    if (role === 'date') hint = `format: ${detectDateFormat(value)}`;
    if (role === 'hours') hint = `format: ${detectDurationFormat(value)}`;
    return `<tr>
      <td style="width:26%"><code>${escapeHtml(name)}</code></td>
      <td style="width:34%"><input readonly value="${escapeHtml(value)}"></td>
      <td style="width:22%"><select data-param="${escapeHtml(name)}">${opts}</select></td>
      <td class="muted" style="width:18%">${hint}</td>
    </tr>`;
  }).join('');

  $('mapping').innerHTML =
    `<thead><tr><th>Parameter</th><th>Recorded value</th><th>Means</th><th>Detected</th></tr></thead>
     <tbody>${rows}</tbody>`;

  $('mapping').querySelectorAll('select').forEach((sel) => {
    sel.onchange = () => renderMappingHints();
  });
}

function renderMappingHints() {
  const tpl = cfg.zoho.template;
  $('mapping').querySelectorAll('select').forEach((sel) => {
    const cell = sel.closest('tr').lastElementChild;
    const value = tpl.params[sel.dataset.param];
    cell.textContent =
      sel.value === 'date' ? `format: ${detectDateFormat(value)}`
      : sel.value === 'hours' ? `format: ${detectDurationFormat(value)}`
      : '';
  });
}

function collectMapping() {
  const mapping = {};
  $('mapping').querySelectorAll('select').forEach((sel) => {
    mapping[sel.dataset.param] = sel.value;
  });
  return mapping;
}

const flash = (id, text) => {
  $(id).textContent = text;
  setTimeout(() => { $(id).textContent = ''; }, 2500);
};

$('record').onclick = async () => {
  if (cfg.safeCapture) await send('disarmSafeCapture');
  await send('setConfig', { patch: { recording: !cfg.recording } });
  await refresh();
};

$('safeCapture').onclick = async () => {
  const status = await send('status');
  await send(status.safeCaptureArmed ? 'disarmSafeCapture' : 'armSafeCapture');
  await refresh();
};

// The service worker tells us the moment a blocked submit is captured.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'safeCaptured') refresh();
});

$('refreshTempo').onclick = renderTempoSeen;

$('clearRec').onclick = async () => {
  await send('clearRecorded');
  await refresh();
};

$('saveMapping').onclick = async () => {
  await send('setConfig', { patch: { zoho: { mapping: collectMapping() } } });
  await refresh();
  flash('mapSaved', 'Saved.');
};

$('saveSettings').onclick = async () => {
  await send('setConfig', {
    patch: {
      targetHoursPerDay: Number($('hoursPerDay').value) || 8,
      roundToMinutes: Number($('rounding').value) || 15,
      jira: { baseUrl: $('jiraBase').value.trim().replace(/\/+$/, '') },
      compressWorkItems: $('compressWorkItems').checked,
      zoho: {
        projectName: $('projectName').value.trim(),
        jobName: $('jobName').value.trim(),
      },
      tempo: { token: $('tempoToken').value.trim() },
    },
  });
  await refresh();
  flash('savedMsg', 'Saved.');
};

$('reset').onclick = async () => {
  await send('resetConfig');
  await send('clearRecorded');
  await refresh();
  flash('savedMsg', 'Reset.');
};

async function runTest(dryRun) {
  $('testOut').textContent = dryRun ? 'Building…' : 'Sending…';
  try {
    const res = await send('testLog', {
      date: $('testDate').value,
      hours: Number($('testHours').value),
      project: cfg.zoho.lastProject,
      workItem: $('testItem').value,
      dryRun,
    });
    $('testOut').textContent = dryRun
      ? `Would send (nothing was sent):\n${res.request.method} ${res.request.url}\n\n` +
        `Headers:\n${JSON.stringify(res.request.headers, null, 2)}\n\n` +
        `Body params:\n${JSON.stringify(res.sentParams, null, 2)}`
      : 'Sent:\n' + JSON.stringify(res.sentParams, null, 2) +
        '\n\nZoho replied:\n' + JSON.stringify(res.response, null, 2);
  } catch (e) {
    $('testOut').textContent = 'Failed: ' + e.message;
  }
}

$('testPreview').onclick = () => runTest(true);
$('testSend').onclick = () => runTest(false);

refresh();
