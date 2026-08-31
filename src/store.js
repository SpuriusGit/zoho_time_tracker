// Persistent config + captured request templates.

const DEFAULTS = {
  jira: {
    baseUrl: 'https://5hyaku.atlassian.net',
    accountId: '',
  },
  tempo: {
    baseUrl: 'https://api.tempo.io',
    // Static Tempo API token (Tempo → Settings → API integration). Optional:
    // when empty we fall back to the Authorization header captured from the
    // Tempo iframe while you have the Tempo tab open.
    token: '',
    capturedAuth: '',
    capturedAt: 0,
    capturedOrigin: '',
  },
  zoho: {
    // Captured "add time log" request, recorded once from the real Zoho UI.
    template: null,
    // param name -> role ('date' | 'hours' | 'description' | 'workItem' |
    // 'project' | 'ignore')
    mapping: {},
    // Optional captured GET that returns the project/job list.
    listTemplate: null,
    lastProject: '',
    // Used by the "Open in Zoho" flow, which fills the modal instead of
    // replaying an API call.
    projectName: 'ShoreLake (Lit)',
    jobName: 'Software Development',
    timelogsUrl: 'https://people.zoho.com/scimus/zp#timetracker/mydata/timelogs-mode:calendar',
  },
  compressWorkItems: true,
  targetHoursPerDay: 8,
  roundToMinutes: 15,
  recording: false,
  safeCapture: false,
};

function deepMerge(base, patch) {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base?.[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export async function getConfig() {
  const { config } = await chrome.storage.local.get('config');
  return deepMerge(DEFAULTS, config || {});
}

export async function setConfig(patch) {
  const next = deepMerge(await getConfig(), patch);
  await chrome.storage.local.set({ config: next });
  return next;
}

export async function resetConfig() {
  await chrome.storage.local.set({ config: {} });
  return getConfig();
}

export { DEFAULTS };
