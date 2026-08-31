// Observes network traffic so the extension can (a) borrow Tempo's auth header
// and (b) learn the exact request Zoho's UI makes when you add a time log.
//
// Nothing is captured from Zoho unless you turn Recording on in Options.

import { getConfig, setConfig } from './store.js';
import { disarm } from './safecapture.js';

const TEMPO_API = /^https:\/\/api\.tempo\.io\//;
const TEMPO_ANY = /^https:\/\/[^/]*\.tempo\.io\//;
const ATLASSIAN = /^https:\/\/[^/]*\.atlassian\.net\//;
const MAX_TEMPO_SEEN = 40;
const ZOHO = /^https:\/\/[^/]*\.zoho\.(com|eu)\//;

// Headers that fetch() refuses to set, or that must be recomputed per request.
const UNSAFE_HEADERS = new Set([
  'host', 'connection', 'content-length', 'cookie', 'cookie2', 'origin',
  'referer', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-dest',
  'sec-ch-ua', 'sec-ch-ua-mobile', 'sec-ch-ua-platform', 'user-agent',
  'accept-encoding', 'date', 'expect', 'keep-alive', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'via',
]);

const MAX_RECORDED = 30;
const pending = new Map(); // requestId -> partial record

function decodeRawBody(raw) {
  if (!raw?.length) return '';
  const decoder = new TextDecoder('utf-8');
  return raw.map((chunk) => (chunk.bytes ? decoder.decode(chunk.bytes) : '')).join('');
}

function parseBody(requestBody) {
  if (!requestBody) return { bodyType: 'none', params: {}, rawBody: '' };

  if (requestBody.formData) {
    const params = {};
    for (const [k, v] of Object.entries(requestBody.formData)) {
      params[k] = Array.isArray(v) ? v.join(',') : String(v);
    }
    return { bodyType: 'form', params, rawBody: '' };
  }

  const raw = decodeRawBody(requestBody.raw);
  if (!raw) return { bodyType: 'none', params: {}, rawBody: '' };

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const params = {};
      for (const [k, v] of Object.entries(parsed)) {
        params[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
      }
      return { bodyType: 'json', params, rawBody: raw };
    }
  } catch { /* not JSON */ }

  // Zoho frequently posts urlencoded bodies that Chrome hands over as raw.
  if (/^[^=&]+=[^&]*(&|$)/.test(raw)) {
    const params = {};
    for (const [k, v] of new URLSearchParams(raw)) params[k] = v;
    return { bodyType: 'form', params, rawBody: raw };
  }

  return { bodyType: 'raw', params: {}, rawBody: raw };
}

/**
 * Zoho's own JS adds the same custom headers (CSRF token, X-Requested-With)
 * to every XHR, so we can borrow them from any recent Zoho request when the
 * captured one was blocked before its headers went out.
 */
async function rememberHeaders(headers) {
  const useful = {};
  for (const [name, value] of Object.entries(headers)) {
    if (/^(x-|accept$|content-type$)/i.test(name)) useful[name] = value;
  }
  if (!Object.keys(useful).length) return;
  await chrome.storage.local.set({ lastZohoHeaders: useful });
}

async function borrowedHeaders() {
  const { lastZohoHeaders = {} } = await chrome.storage.local.get('lastZohoHeaders');
  return lastZohoHeaders;
}

/** Record a submit that safe capture blocked, then stand the rule down. */
async function captureBlockedSubmit(record) {
  const cfg = await getConfig();
  if (!cfg.safeCapture) return;

  await pushRecorded({ ...record, headers: await borrowedHeaders(), blocked: true });
  await disarm();
  await setConfig({ safeCapture: false, recording: false });
  chrome.runtime.sendMessage({ type: 'safeCaptured', url: record.url }).catch(() => {});
}

async function pushRecorded(record) {
  const { recorded = [] } = await chrome.storage.local.get('recorded');
  // De-duplicate on method+url+param-shape so a chatty UI doesn't flood the list.
  record.signature = `${record.method} ${record.url.split('?')[0]} ${Object.keys(record.params).sort().join(',')}`;
  const next = [record, ...recorded.filter((r) => r.signature !== record.signature)].slice(0, MAX_RECORDED);
  await chrome.storage.local.set({ recorded: next });
}

/**
 * Tempo is reached through more than one host depending on the deployment, so
 * record what we actually observe. Only api.tempo.io tokens are trusted for
 * replay — Connect JWTs from the app host are bound to a single request.
 */
async function noteTempoRequest(details, headers) {
  await bumpHeartbeat();
  const auth = Object.entries(headers)
    .find(([name]) => name.toLowerCase() === 'authorization')?.[1];
  const { origin, pathname } = new URL(details.url);

  const { tempoSeen = [] } = await chrome.storage.local.get('tempoSeen');
  const scheme = auth ? auth.split(' ')[0] : '';
  const entry = {
    origin,
    path: pathname.split('/').slice(0, 5).join('/'),
    method: details.method,
    authScheme: scheme,
    replayable: TEMPO_API.test(details.url) && /^bearer$/i.test(scheme),
    at: Date.now(),
  };
  const key = `${entry.method} ${entry.origin}${entry.path}`;
  const next = [entry, ...tempoSeen.filter((e) => `${e.method} ${e.origin}${e.path}` !== key)]
    .slice(0, MAX_TEMPO_SEEN);
  await chrome.storage.local.set({ tempoSeen: next });

  if (auth && entry.replayable) {
    await setConfig({ tempo: { capturedAuth: auth, capturedAt: Date.now(), capturedOrigin: origin } });
  }
}

async function bumpHeartbeat() {
  const { captureStats = { count: 0 } } = await chrome.storage.local.get('captureStats');
  await chrome.storage.local.set({
    captureStats: { count: (captureStats.count || 0) + 1, last: Date.now() },
  });
}

export async function getCaptureStats() {
  const { captureStats = { count: 0, last: 0 } } = await chrome.storage.local.get('captureStats');
  return captureStats;
}

export async function getTempoSeen() {
  const { tempoSeen = [] } = await chrome.storage.local.get('tempoSeen');
  return tempoSeen;
}

export async function getRecorded() {
  const { recorded = [] } = await chrome.storage.local.get('recorded');
  return recorded;
}

export async function clearRecorded() {
  await chrome.storage.local.set({ recorded: [] });
}

export function installCapture() {
  chrome.webRequest.onBeforeRequest.addListener(
    (details) => {
      if (!ZOHO.test(details.url)) return;
      if (details.method === 'GET' && !/list|project|job|lookup|fetch/i.test(details.url)) return;
      const record = {
        id: details.requestId,
        url: details.url,
        method: details.method,
        capturedAt: Date.now(),
        ...parseBody(details.requestBody),
      };
      pending.set(details.requestId, record);

      // The blocked request dies before onSendHeaders, so capture it here.
      if (details.method !== 'GET' && Object.keys(record.params).length) {
        captureBlockedSubmit(record).catch(() => {});
      }
    },
    { urls: ['https://*.zoho.com/*', 'https://*.zoho.eu/*'] },
    ['requestBody']
  );

  chrome.webRequest.onSendHeaders.addListener(
    async (details) => {
      const headers = {};
      for (const h of details.requestHeaders || []) {
        if (!UNSAFE_HEADERS.has(h.name.toLowerCase())) headers[h.name] = h.value;
      }

      if (TEMPO_ANY.test(details.url)) {
        await noteTempoRequest(details, headers);
        return;
      }

      if (ATLASSIAN.test(details.url)) {
        // Only worth noting if it carries a token or mentions Tempo — Jira
        // itself is far too chatty to record wholesale.
        const hasAuth = Object.keys(headers).some((n) => n.toLowerCase() === 'authorization');
        if (hasAuth || /tempo/i.test(details.url)) {
          await noteTempoRequest(details, headers);
        }
        return;
      }

      await rememberHeaders(headers);

      const record = pending.get(details.requestId);
      if (!record) return;
      pending.delete(details.requestId);

      const cfg = await getConfig();
      if (!cfg.recording) return;
      await pushRecorded({ ...record, headers });
    },
    {
      urls: [
        'https://*.tempo.io/*',
        'https://*.atlassian.net/*',
        'https://*.zoho.com/*',
        'https://*.zoho.eu/*',
      ],
    },
    ['requestHeaders', 'extraHeaders']
  );

  // Drop half-finished records so the map cannot grow without bound.
  for (const event of [chrome.webRequest.onCompleted, chrome.webRequest.onErrorOccurred]) {
    event.addListener(
      (details) => pending.delete(details.requestId),
      { urls: ['https://*.zoho.com/*', 'https://*.zoho.eu/*'] }
    );
  }
}
