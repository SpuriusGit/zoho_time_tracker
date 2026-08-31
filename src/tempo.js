// Reads worklogs out of Tempo and resolves Jira issue ids to keys.
//
// Auth strategy, in order:
//   1. A static Tempo API token, if you set one in Options.
//   2. The Authorization header captured from the Tempo iframe while the
//      Tempo tab is open (see capture.js). Connect JWTs are short-lived,
//      so this needs the Tempo tab loaded recently.
// Jira itself is called with your normal session cookies.

import { getConfig, setConfig } from './store.js';
import { request } from './relay.js';

const JIRA_TAB_PATTERNS = ['https://*.atlassian.net/*'];

class HttpError extends Error {
  constructor(status, url, body) {
    super(`${status} on ${url}${body ? ` — ${String(body).slice(0, 300)}` : ''}`);
    this.status = status;
    this.url = url;
  }
}

async function json(url, init = {}) {
  const res = await fetch(url, init);
  const text = await res.text();
  if (!res.ok) throw new HttpError(res.status, url, text);
  return text ? JSON.parse(text) : null;
}

/** Jira REST call, routed through an open Jira tab when there is one. */
async function jiraJson(url) {
  const res = await request(
    { url, method: 'GET', headers: { Accept: 'application/json' }, body: null },
    { patterns: JIRA_TAB_PATTERNS }
  );
  if (!res.ok) throw new HttpError(res.status, url, res.text);
  return res.text ? JSON.parse(res.text) : null;
}

function tempoAuthHeader(cfg) {
  if (cfg.tempo.token) return `Bearer ${cfg.tempo.token}`;
  if (cfg.tempo.capturedAuth) return cfg.tempo.capturedAuth;
  return null;
}

export async function getJiraSelf() {
  const cfg = await getConfig();
  return jiraJson(`${cfg.jira.baseUrl}/rest/api/3/myself`);
}

/** Resolve Jira numeric issue ids -> { id: {key, summary} }. */
export async function resolveIssues(ids) {
  const cfg = await getConfig();
  const unique = [...new Set(ids.filter(Boolean).map(String))];
  const out = {};
  if (!unique.length) return out;

  for (let i = 0; i < unique.length; i += 80) {
    const batch = unique.slice(i, i + 80);
    const jql = `id in (${batch.join(',')})`;
    const params = new URLSearchParams({ jql, fields: 'summary', maxResults: '100' });
    let data;
    try {
      // Jira Cloud's current search endpoint.
      data = await jiraJson(`${cfg.jira.baseUrl}/rest/api/3/search/jql?${params}`);
    } catch (e) {
      if (e.status !== 404 && e.status !== 410) throw e;
      data = await jiraJson(`${cfg.jira.baseUrl}/rest/api/3/search?${params}`);
    }
    for (const issue of data?.issues || []) {
      out[String(issue.id)] = { key: issue.key, summary: issue.fields?.summary || '' };
    }
  }
  return out;
}

/**
 * Fetch worklogs for the signed-in user between two yyyy-MM-dd dates.
 * @returns [{ date, issueId, issueKey, issueSummary, seconds, description }]
 */
export async function fetchWorklogs(from, to) {
  const cfg = await getConfig();
  const auth = tempoAuthHeader(cfg);
  if (!auth) {
    throw new Error(
      'No Tempo credentials. Open your Tempo tab so the extension can pick up ' +
      'its auth header, or paste a Tempo API token in Options.'
    );
  }

  let accountId = cfg.jira.accountId;
  if (!accountId) {
    const me = await getJiraSelf();
    accountId = me?.accountId;
    if (!accountId) throw new Error('Could not determine your Atlassian accountId — are you signed in to Jira?');
    await setConfig({ jira: { accountId } });
  }

  const results = [];
  const headers = { Authorization: auth, Accept: 'application/json' };
  let url = `${cfg.tempo.baseUrl}/4/worklogs/user/${encodeURIComponent(accountId)}` +
            `?from=${from}&to=${to}&limit=1000`;

  while (url) {
    let page;
    try {
      page = await json(url, { headers });
    } catch (e) {
      if (e.status === 404 && url.includes('/4/')) {
        // Older Tempo Cloud deployments expose /core/3.
        url = url.replace('/4/', '/core/3/');
        continue;
      }
      if (e.status === 401 || e.status === 403) {
        throw new Error(
          'Tempo rejected the credentials (' + e.status + '). Reload your Tempo tab ' +
          'to refresh the captured token, or set a Tempo API token in Options.'
        );
      }
      throw e;
    }
    results.push(...(page.results || []));
    url = page.metadata?.next || null;
  }

  const issueIds = results.map((w) => w.issue?.id).filter(Boolean);
  const issues = await resolveIssues(issueIds).catch(() => ({}));

  return results.map((w) => {
    const id = w.issue?.id ? String(w.issue.id) : '';
    return {
      date: w.startDate,
      issueId: id,
      // /core/3 already carries the key; /4 only gives the id.
      issueKey: w.issue?.key || issues[id]?.key || (id ? `#${id}` : ''),
      issueSummary: issues[id]?.summary || '',
      seconds: w.timeSpentSeconds || 0,
      description: w.description || '',
    };
  });
}
