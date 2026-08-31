// Service worker: routes messages from the popup/options pages.

import { getConfig, setConfig, resetConfig } from './store.js';
import { installCapture, getRecorded, clearRecorded, getTempoSeen, getCaptureStats } from './capture.js';
import { fetchWorklogs } from './tempo.js';
import { arm, disarm, isArmed } from './safecapture.js';
import { findTab, openTab, waitForComplete } from './relay.js';
import { fillZohoTimeLog, probeZohoTimeLog } from './fill.js';
import { formatWorkItems } from './workitems.js';
import { formatDate } from './zoho.js';
import { submitTimeLog, dryRunTimeLog, fetchList, guessMapping } from './zoho.js';
import { buildPlan } from './plan.js';
import { BUILD } from './version.js';

installCapture();
console.log('[tempo-zoho] service worker started, build', BUILD);

const TEMPO_AUTH_MAX_AGE_MS = 10 * 60 * 1000;

async function setBadge(text, color = '#216e4e') {
  try {
    await chrome.action.setBadgeText({ text });
    if (text) await chrome.action.setBadgeBackgroundColor({ color });
  } catch { /* badge is cosmetic */ }
}

/** Persist the fill outcome and flag it on the toolbar icon. */
async function publishReport(entry) {
  const filledCount = Object.keys(entry.report.filled || {}).length;
  const missing = (entry.report.notes || []).length;
  await chrome.storage.local.set({ lastFillReport: { ...entry, at: Date.now() } });
  await setBadge(
    filledCount === 0 ? '!' : missing ? '~' : '\u2713',
    filledCount === 0 ? '#ae2e24' : missing ? '#974f0c' : '#216e4e'
  );
  console.log(LOG, 'report', entry.date, entry.report);
}

function progress(payload) {
  // The popup may be closed; a missing receiver is not an error worth surfacing.
  chrome.runtime.sendMessage({ type: 'progress', ...payload }).catch(() => {});
}

/** Build the Work Item / description text for one planned entry. */
function describeEntry(entry) {
  const summary = entry.issueSummary ? ` ${entry.issueSummary}` : '';
  return {
    workItem: entry.issueKey,
    description: (entry.descriptions?.length
      ? entry.descriptions.join('; ')
      : `${entry.issueKey}${summary}`).slice(0, 500),
  };
}

const LOG = '[tempo-zoho]';

/**
 * Record where we are. The popup polls this, so progress stays visible even
 * when the reply channel dies with the popup or the worker is torn down.
 */
async function setStep(step, extra = {}) {
  console.log(LOG, step, extra);
  await chrome.storage.local.set({ currentStep: { step, at: Date.now(), ...extra } });
}

async function clearStep() {
  await chrome.storage.local.remove('currentStep');
}

/** Reject rather than hang when a step stalls. */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms)),
  ]);
}

/** Focus Zoho and prefill the Add Time Log modal for one day. */
async function openInZohoImpl({ date, issueKeys }) {
  const cfg = await getConfig();
  const workItem = formatWorkItems(issueKeys, { compress: cfg.compressWorkItems });
  const targetSeconds = Math.round(cfg.targetHoursPerDay * 3600);
  const steps = [];

  const zohoPatterns = ['https://*.zoho.com/*', 'https://*.zoho.eu/*'];
  await setStep('looking for a Zoho tab');
  let tab = await withTimeout(findTab(zohoPatterns), 5000, 'Looking for a Zoho tab');

  if (!tab) {
    await setStep('opening a new Zoho tab');
    tab = await withTimeout(openTab(cfg.zoho.timelogsUrl, { active: true }), 30000, 'Opening Zoho');
    steps.push('opened a new Zoho tab');
  } else {
    // Switch first: the user asked to be taken there, and this also frees the
    // popup instead of leaving it spinning while we work.
    await setStep('switching to the Zoho tab', { tabId: tab.id, url: tab.url });
    await chrome.tabs.update(tab.id, { active: true });
    try {
      await chrome.windows.update(tab.windowId, { focused: true });
    } catch { /* window may be gone; the tab switch is what matters */ }

    if (!/timetracker/i.test(tab.url || '')) {
      await setStep('navigating to Time Tracker');
      await chrome.tabs.update(tab.id, { url: cfg.zoho.timelogsUrl });
      // Zoho routes on the URL hash, so navigating within the app fires no
      // load event at all. Poll the tab instead of waiting for one.
      const ready = await withTimeout(waitUntilReady(tab.id), 20000, 'Loading the Time Tracker page');
      steps.push('navigated to Time Tracker');
      if (!ready) {
        // Worth filling anyway: the modal often appears after the tab settles.
        steps.push('the page was still loading — filled anyway, check the result');
      }
    }
  }

  const values = {
    // The calendar tags each day cell with M-D-YYYY, unpadded.
    dayAttr: calendarDayAttr(date),
    // Zoho's date field is fussy, so hand the filler several renderings.
    dateCandidates: ['dd-MM-yyyy', 'yyyy-MM-dd', 'dd/MM/yyyy', 'MM/dd/yyyy', 'dd-MMM-yyyy']
      .map((fmt) => formatDate(date, fmt)),
    hours: {
      hhmm: `${String(Math.floor(targetSeconds / 3600)).padStart(2, '0')}:` +
            `${String(Math.round((targetSeconds % 3600) / 60)).padStart(2, '0')}`,
      decimal: (targetSeconds / 3600).toFixed(2),
      whole: String(Math.round(targetSeconds / 3600)),
    },
    projectName: cfg.zoho.projectName,
    jobName: cfg.zoho.jobName,
    workItem,
  };

  // Zoho People runs the time tracker inside an iframe, so the filler has to
  // land in that frame rather than in the top document.
  await setStep('waiting for the Zoho calendar', { tabId: tab.id });
  const frame = await withTimeout(findTimeTrackerFrame(tab.id, values.dayAttr), 40000, 'Waiting for the Zoho calendar');
  if (frame.note) steps.push(frame.note);

  await setStep('filling the form', { tabId: tab.id, frameId: frame.frameId });
  const [injection] = await withTimeout(
    chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [frame.frameId] },
      world: 'ISOLATED',
      args: [values],
      func: fillZohoTimeLog,
    }),
    45000,
    'Filling the form'
  );

  const report = injection?.result || { ok: false, filled: {}, notes: ['No response from the page.'] };
  report.notes = [...steps, ...(report.notes || [])];
  // Activating the Zoho tab closes the popup, taking the reply channel with
  // it, so the outcome is stashed for the next time the popup opens.
  await publishReport({ date, workItem, report });
  await clearStep();
  return { workItem, values, report };
}

/** yyyy-MM-dd → the calendar's cell attribute, M-D-YYYY with no zero padding. */
function calendarDayAttr(date) {
  const [y, m, d] = date.split('-').map(Number);
  return `${m}-${d}-${y}`;
}

/**
 * Probe every frame until one shows the requested day, then return its id.
 * The page reports "complete" while the hash-routed app is still booting, so
 * this is also what waits for the calendar to exist at all.
 */
async function findTimeTrackerFrame(tabId, dayAttr, timeout = 35000) {
  const deadline = Date.now() + timeout;
  let frameErrors = 0;

  for (;;) {
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'ISOLATED',
        args: [dayAttr],
        func: probeZohoTimeLog,
      });
    } catch (e) {
      // An iframe that navigates mid-probe takes its frame id with it; that
      // is worth one more pass. Anything else (no permission, tab closed) is
      // permanent, and spinning on it would just hide the real message.
      if (!/frame/i.test(String(e?.message)) || ++frameErrors > 3) throw e;
      await new Promise((r) => setTimeout(r, 300));
      continue;
    }

    const frames = results.filter((r) => r?.result);
    const dialog = frames.find((r) => r.result.hasDialog);
    if (dialog) return { frameId: dialog.frameId, note: null };

    const day = frames.find((r) => r.result.hasDay);
    if (day) return { frameId: day.frameId, note: null };

    // The calendar is up but on another month: this is still the right frame,
    // and the filler pages the calendar itself.
    const calendar = frames.find((r) => r.result.dayCells > 0);
    if (calendar) return { frameId: calendar.frameId, note: null };

    const button = frames.find((r) => r.result.addButtons > 0);
    if (button) return { frameId: button.frameId, note: null };

    if (Date.now() > deadline) {
      return { frameId: frames[0]?.frameId ?? 0, note: 'the Zoho calendar never appeared — filled against the page as-is' };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Poll until the tab reports it finished loading. */
async function waitUntilReady(tabId, timeout = 12000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('The Zoho tab was closed.');
    if (tab.status === 'complete') return true;
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const handlers = {
  async ping() {
    // Listing the handlers lets the popup tell "not implemented in this build"
    // apart from "implemented but stalls".
    return { build: BUILD, handlers: Object.keys(handlers) };
  },

  async status() {
    const cfg = await getConfig();
    const recorded = await getRecorded();
    return {
      tempoReady: Boolean(cfg.tempo.token) ||
        (Boolean(cfg.tempo.capturedAuth) && Date.now() - cfg.tempo.capturedAt < TEMPO_AUTH_MAX_AGE_MS),
      tempoStale: !cfg.tempo.token && Boolean(cfg.tempo.capturedAuth) &&
        Date.now() - cfg.tempo.capturedAt >= TEMPO_AUTH_MAX_AGE_MS,
      zohoReady: Boolean(cfg.zoho.template),
      recording: cfg.recording,
      safeCapture: cfg.safeCapture,
      safeCaptureArmed: await isArmed(),
      recordedCount: recorded.length,
      config: cfg,
    };
  },

  async preview({ from, to }) {
    const cfg = await getConfig();
    const worklogs = await fetchWorklogs(from, to);
    return {
      worklogs,
      plan: buildPlan(worklogs, {
        targetHoursPerDay: cfg.targetHoursPerDay,
        roundToMinutes: cfg.roundToMinutes,
      }),
    };
  },

  async sync({ plan, project, skipDates = [], dryRun = false }) {
    const send = dryRun ? dryRunTimeLog : submitTimeLog;
    const results = [];
    const days = plan.filter((d) => !skipDates.includes(d.date));
    const total = days.reduce((s, d) => s + d.entries.length, 0);
    let done = 0;

    for (const day of days) {
      for (const entry of day.entries) {
        const label = `${day.date} ${entry.issueKey}`;
        try {
          const res = await send({
            date: day.date,
            seconds: entry.planned,
            project,
            ...describeEntry(entry),
          });
          results.push({ ok: true, label, dryRun, sentParams: res.sentParams, request: res.request });
        } catch (e) {
          results.push({ ok: false, label, error: String(e.message || e) });
        }
        done++;
        progress({ done, total, label, last: results[results.length - 1] });
      }
    }
    return { results, total, dryRun };
  },

  /**
   * Bring up Zoho with the Add Time Log modal prefilled for one day.
   * Deliberately stops short of saving — the user presses Save.
   */
  /**
   * Answers immediately and does the work detached.
   *
   * The job outlives its caller either way: focusing the Zoho tab closes the
   * popup, and the worker can be torn down mid-flight. Tying a multi-second
   * job to the message channel meant that when either happened the reply never
   * arrived and the popup hung. Progress and the outcome go through storage.
   */
  async openInZoho({ date, issueKeys }) {
    await setStep('starting', { date });

    openInZohoImpl({ date, issueKeys }).catch(async (e) => {
      console.error(LOG, 'openInZoho failed:', e);
      await publishReport({
        date,
        workItem: '',
        report: { ok: false, filled: {}, notes: [String(e?.message || e)] },
      }).catch(() => {});
      await clearStep().catch(() => {});
    });

    return { started: true, date };
  },

  async currentStep() {
    const { currentStep = null } = await chrome.storage.local.get('currentStep');
    return currentStep;
  },

  async lastReport() {
    const { lastFillReport = null } = await chrome.storage.local.get('lastFillReport');
    return lastFillReport;
  },

  async clearBadge() {
    await setBadge('');
    return { ok: true };
  },

  async getConfig() {
    return getConfig();
  },

  async setConfig({ patch }) {
    return setConfig(patch);
  },

  async resetConfig() {
    return resetConfig();
  },

  async getRecorded() {
    return getRecorded();
  },

  /** Block Zoho submits and record the first one, creating no time log. */
  async armSafeCapture() {
    await arm();
    await setConfig({ safeCapture: true, recording: true });
    return { armed: true };
  },

  async disarmSafeCapture() {
    await disarm();
    await setConfig({ safeCapture: false, recording: false });
    return { armed: false };
  },

  async tempoSeen() {
    return { seen: await getTempoSeen(), stats: await getCaptureStats() };
  },

  async clearRecorded() {
    await clearRecorded();
    return { ok: true };
  },

  /** Promote one recorded request to be the add-time-log template. */
  async useAsTemplate({ record }) {
    const mapping = guessMapping(record.params);
    return setConfig({ zoho: { template: record, mapping } });
  },

  async useAsList({ record, which }) {
    return setConfig({ zoho: { [which === 'project' ? 'listTemplate' : 'workItemListTemplate']: record } });
  },

  async loadOptions({ which }) {
    const cfg = await getConfig();
    const template = which === 'project' ? cfg.zoho.listTemplate : cfg.zoho.workItemListTemplate;
    return fetchList(template);
  },

  /** Send a single log so you can verify the mapping before syncing a week. */
  async testLog({ date, hours, project, workItem, description, dryRun = false }) {
    return (dryRun ? dryRunTimeLog : submitTimeLog)({
      date,
      seconds: Math.round(Number(hours) * 3600),
      project,
      workItem: workItem ?? 'TEST',
      description: description ?? 'Tempo → Zoho test',
    });
  },
};

// Debug surface: lets the handlers be called straight from the service worker
// console, bypassing message passing entirely. Invaluable when a handler
// misbehaves only in the browser and the reply never arrives.
globalThis.__tz = {
  build: BUILD,
  handlers,
  openInZohoImpl,
  getConfig,
  async try(type, msg = {}) {
    try {
      const data = await handlers[type]({ type, ...msg });
      console.log(LOG, 'OK', type, data);
      return data;
    } catch (e) {
      console.error(LOG, 'THREW', type, e);
      return { error: String(e?.message || e), stack: e?.stack };
    }
  },
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  console.log(LOG, 'message in:', msg?.type);
  const handler = handlers[msg?.type];
  if (!handler) {
    console.warn(LOG, 'no handler for', msg?.type);
    sendResponse({ ok: false, error: `No handler for "${msg?.type}" in build ${BUILD}` });
    return false;
  }
  handler(msg)
    .then((data) => {
      console.log(LOG, 'message out:', msg.type);
      sendResponse({ ok: true, data });
    })
    .catch((e) => {
      console.error(LOG, 'handler failed:', msg.type, e);
      sendResponse({ ok: false, error: String(e?.message || e) });
    });
  return true; // keep the message channel open for the async reply
});
