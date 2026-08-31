// Replays the recorded Zoho "add time log" request with our own values.

import { getConfig } from './store.js';
import { request } from './relay.js';

const ZOHO_TAB_PATTERNS = ['https://*.zoho.com/*', 'https://*.zoho.eu/*'];

export const ROLES = ['ignore', 'date', 'hours', 'minutes', 'description', 'workItem', 'project'];

const ROLE_HINTS = [
  [/^(work)?date$|^logdate$|^fromdate$|date$/i, 'date'],
  [/^mins?$|minutes?$/i, 'minutes'],
  [/hour|hrs|duration|totaltime|^time$|timespent/i, 'hours'],
  [/desc|note|comment|remark/i, 'description'],
  [/workitem|jobname|^job|taskid|^task|activity/i, 'workItem'],
  [/project/i, 'project'],
];

/** Best-effort guess of what each recorded body parameter means. */
export function guessMapping(params) {
  const mapping = {};
  for (const name of Object.keys(params || {})) {
    mapping[name] = ROLE_HINTS.find(([re]) => re.test(name))?.[1] || 'ignore';
  }
  // Never map two params to 'date'/'hours'; keep the most specific match only.
  for (const role of ['date', 'hours']) {
    const hits = Object.keys(mapping).filter((k) => mapping[k] === role);
    if (hits.length > 1) {
      hits.sort((a, b) => a.length - b.length);
      for (const extra of hits.slice(1)) mapping[extra] = 'ignore';
    }
  }
  return mapping;
}

const DATE_PATTERNS = [
  { re: /^(\d{4})-(\d{1,2})-(\d{1,2})$/, fmt: 'yyyy-MM-dd' },
  { re: /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/, fmt: 'yyyy/MM/dd' },
  { re: /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/, fmt: 'dd-MMM-yyyy' },
  { re: /^(\d{1,2})-(\d{1,2})-(\d{4})$/, fmt: 'dd-MM-yyyy', sep: '-' },
  { re: /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/, fmt: 'dd/MM/yyyy', sep: '/' },
];

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Infer the date format Zoho expects from the value that was recorded.
 * Day-first and month-first are indistinguishable when both components are
 * <= 12, so we assume day-first (Zoho's default) and let Options override.
 */
export function detectDateFormat(sample) {
  const s = String(sample || '').trim();
  for (const { re, fmt, sep } of DATE_PATTERNS) {
    const m = s.match(re);
    if (!m) continue;
    if (!sep) return fmt;
    const first = Number(m[1]);
    const second = Number(m[2]);
    if (first > 12) return fmt;                       // must be the day
    if (second > 12) return `MM${sep}dd${sep}yyyy`;   // must be the month
    return fmt;                                       // ambiguous → day-first
  }
  return 'dd-MM-yyyy';
}

export function formatDate(isoDate, fmt) {
  const [y, m, d] = isoDate.split('-');
  switch (fmt) {
    case 'yyyy-MM-dd': return `${y}-${m}-${d}`;
    case 'yyyy/MM/dd': return `${y}/${m}/${d}`;
    case 'dd-MM-yyyy': return `${d}-${m}-${y}`;
    case 'dd/MM/yyyy': return `${d}/${m}/${y}`;
    case 'MM-dd-yyyy': return `${m}-${d}-${y}`;
    case 'MM/dd/yyyy': return `${m}/${d}/${y}`;
    case 'dd-MMM-yyyy': return `${d}-${MONTHS[Number(m) - 1]}-${y}`;
    default: return `${d}-${m}-${y}`;
  }
}

/** Match the shape of the recorded duration value: "08:00", "8.5", or "480". */
export function detectDurationFormat(sample) {
  const s = String(sample ?? '').trim();
  if (/^\d{1,2}:\d{2}$/.test(s)) return 'hh:mm';
  if (/^\d+([.,]\d+)?$/.test(s)) {
    const n = Number(s.replace(',', '.'));
    return n > 24 ? 'minutes' : 'decimal';
  }
  return 'hh:mm';
}

export function formatDuration(seconds, fmt) {
  const totalMinutes = Math.round(seconds / 60);
  switch (fmt) {
    case 'minutes': return String(totalMinutes);
    case 'decimal': return (seconds / 3600).toFixed(2);
    case 'hh:mm':
    default:
      return `${String(Math.floor(totalMinutes / 60)).padStart(2, '0')}:${String(totalMinutes % 60).padStart(2, '0')}`;
  }
}

/**
 * Produce the concrete params for one Zoho time log by taking the recorded
 * request and overwriting only the fields we know the meaning of.
 */
export function buildParams(template, mapping, values) {
  const params = { ...template.params };
  const dateParam = Object.entries(mapping).find(([, role]) => role === 'date')?.[0];
  const dateFmt = values.dateFormat || detectDateFormat(dateParam ? template.params[dateParam] : '');

  for (const [name, role] of Object.entries(mapping)) {
    switch (role) {
      case 'date':
        params[name] = formatDate(values.date, dateFmt);
        break;
      case 'hours': {
        const fmt = detectDurationFormat(template.params[name]);
        // When the payload splits hours and minutes, 'hours' holds whole hours.
        const hasMinutes = Object.values(mapping).includes('minutes');
        params[name] = hasMinutes
          ? String(Math.floor(values.seconds / 3600))
          : formatDuration(values.seconds, fmt);
        break;
      }
      case 'minutes':
        params[name] = String(Math.round((values.seconds % 3600) / 60));
        break;
      case 'description':
        if (values.description != null) params[name] = values.description;
        break;
      case 'workItem':
        if (values.workItem != null) params[name] = values.workItem;
        break;
      case 'project':
        if (values.project) params[name] = values.project;
        break;
      default:
        break; // 'ignore' — replay whatever was recorded
    }
  }
  return params;
}

function encodeBody(template, params) {
  if (template.bodyType === 'json') return JSON.stringify(params);
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) body.append(k, v);
  return body.toString();
}

/**
 * Assemble the exact HTTP request that would create one time log.
 * Pure: builds the request without sending it, so it can back a dry run.
 */
export async function buildRequest(values) {
  const cfg = await getConfig();
  const template = cfg.zoho.template;
  if (!template) throw new Error('No recorded Zoho request yet — record one in Options first.');

  const params = buildParams(template, cfg.zoho.mapping, values);
  const headers = { ...(template.headers || {}) };
  if (template.bodyType === 'json') headers['Content-Type'] = 'application/json';
  else if (template.bodyType === 'form') headers['Content-Type'] = 'application/x-www-form-urlencoded; charset=UTF-8';

  return {
    url: template.url,
    method: template.method || 'POST',
    headers,
    body: template.method === 'GET' ? null : encodeBody(template, params),
    params,
  };
}

/** Show what would be sent, without touching Zoho. */
export async function dryRunTimeLog(values) {
  const req = await buildRequest(values);
  return { ok: true, dryRun: true, request: req, sentParams: req.params };
}

/** Send one time log to Zoho by replaying the recorded request. */
export async function submitTimeLog(values) {
  const req = await buildRequest(values);
  const { params } = req;

  const res = await request(
    { url: req.url, method: req.method, headers: req.headers, body: req.body },
    { patterns: ZOHO_TAB_PATTERNS, openIfMissing: new URL(req.url).origin }
  );

  const text = res.text;
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* Zoho sometimes answers with HTML */ }

  // Zoho likes to answer 200 with an error payload, so check the body too.
  const looksFailed =
    !res.ok ||
    /"(status|errorCode)"\s*:\s*"?(1|failure|error)/i.test(text) ||
    /session\s*expired|please\s*login/i.test(text);

  if (looksFailed) {
    const how = res.ok ? 'answered 200 but the body reads as an error' : `answered ${res.status}`;
    throw new Error(`Zoho ${how} for ${values.date}: ${text.slice(0, 200)}`);
  }
  return { ok: true, response: parsed ?? text.slice(0, 200), sentParams: params };
}

/**
 * Replay a recorded GET (project or work-item list) and pull {id, name} pairs
 * out of whatever JSON shape Zoho returns.
 */
export async function fetchList(template) {
  if (!template) return [];
  const res = await request(
    { url: template.url, method: 'GET', headers: template.headers || {}, body: null },
    { patterns: ZOHO_TAB_PATTERNS, openIfMissing: new URL(template.url).origin }
  );
  if (!res.ok) throw new Error(`List request failed: ${res.status}`);
  return extractOptions(JSON.parse(res.text));
}

const ID_KEYS = /^(id|.*id|.*_id|recordid|erecno|key|value)$/i;
const NAME_KEYS = /^(name|.*name|label|text|title|displayname|description)$/i;

/** Walk arbitrary JSON and collect every object that looks like {id, name}. */
export function extractOptions(data, depth = 0, seen = new Set()) {
  if (depth > 6 || data == null || typeof data !== 'object') return [];
  if (seen.has(data)) return [];
  seen.add(data);

  const out = [];
  if (Array.isArray(data)) {
    for (const item of data) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const keys = Object.keys(item);
        const nameKey = keys.find((k) => NAME_KEYS.test(k));
        const idCandidates = keys.filter((k) => ID_KEYS.test(k) && k !== nameKey);
        const prefix = nameKey ? nameKey.replace(/name$/i, '').toLowerCase() : '';
        const idKey =
          idCandidates.find((k) => k.toLowerCase() === 'id') ||
          (prefix && idCandidates.find((k) => k.toLowerCase() === `${prefix}id`)) ||
          idCandidates[0];
        if (idKey && nameKey) {
          out.push({ id: String(item[idKey]), name: String(item[nameKey]) });
          continue;
        }
      }
      out.push(...extractOptions(item, depth + 1, seen));
    }
    return out;
  }

  for (const value of Object.values(data)) {
    out.push(...extractOptions(value, depth + 1, seen));
  }
  return out;
}
