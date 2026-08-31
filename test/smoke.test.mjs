// Loads the service worker the way Chrome does, against a stubbed chrome API.
// node --check only validates syntax per file; this catches bad imports,
// missing exports and anything that throws at module load.

const listeners = { message: [], webRequest: [], tabUpdated: [] };
const filledFrameIds = [];
const store = {};
const tabState = { tabs: [], status: 'complete', updates: [] };

const evt = (bucket) => ({
  addListener: (fn) => bucket.push(fn),
  removeListener: () => {},
});

globalThis.chrome = {
  runtime: {
    onMessage: evt(listeners.message),
    sendMessage: async () => ({}),
    openOptionsPage: () => {},
    lastError: null,
  },
  storage: {
    local: {
      get: async (key) => {
        if (typeof key === 'string') return key in store ? { [key]: store[key] } : {};
        return { ...store };
      },
      set: async (obj) => Object.assign(store, obj),
      remove: async (keys) => {
        for (const k of [].concat(keys)) delete store[k];
      },
    },
  },
  webRequest: {
    onBeforeRequest: evt(listeners.webRequest),
    onSendHeaders: evt(listeners.webRequest),
    onCompleted: evt(listeners.webRequest),
    onErrorOccurred: evt(listeners.webRequest),
  },
  declarativeNetRequest: {
    updateDynamicRules: async () => {},
    getDynamicRules: async () => [],
  },
  tabs: {
    query: async () => tabState.tabs,
    get: async (id) => tabState.tabs.find((t) => t.id === id) || { id, status: tabState.status },
    create: async () => {
      const tab = { id: 1, windowId: 1, status: 'complete' };
      // Real Chrome fires this; without it openTab would wait out its timeout.
      setTimeout(() => listeners.tabUpdated.forEach((fn) => fn(tab.id, { status: 'complete' })), 10);
      return tab;
    },
    update: async (id, props) => { tabState.updates.push(props); },
    onUpdated: evt(listeners.tabUpdated),
  },
  windows: { update: async () => {} },
  scripting: {
    // Two different injections run per job: the frame probe first, then the
    // filler in whichever frame the probe picked.
    executeScript: async ({ func, args, target }) => (
      func?.name === 'fillZohoTimeLog' && filledFrameIds.push(target?.frameIds),
      (func?.name === 'probeZohoTimeLog'
        ? [{ frameId: 3, result: {
            url: 'https://people.zoho.com/scimus/zp#timetracker',
            hasDialog: false, hasDay: args?.[0] === '8-25-2026', dayCells: 31, addButtons: 31,
          } }]
        : [{ frameId: 3, result: {
            ok: true, opened: true,
            filled: { date: '25-08-2026', hours: '08:00' }, notes: ['test note'],
          } }])),
  },
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
};

let fails = 0;
const check = (name, cond, extra) => {
  if (!cond) { fails++; console.log('FAIL', name, extra ?? ''); }
  else console.log('  ok', name);
};

try {
  await import('../src/background.js');
  console.log('  ok service worker module loaded');
} catch (e) {
  fails++;
  console.log('FAIL service worker failed to load:\n   ', e.message);
  console.log(e.stack.split('\n').slice(0, 6).join('\n'));
}

check('registered a message listener', listeners.message.length === 1, listeners.message.length);
check('registered webRequest listeners', listeners.webRequest.length >= 3, listeners.webRequest.length);

// Every handler the UI calls must exist and answer.
const call = (msg) => new Promise((resolve) => {
  const kept = listeners.message[0](msg, {}, resolve);
  if (!kept) resolve({ ok: false, error: 'listener did not keep the channel open' });
});

for (const type of ['ping', 'status', 'getConfig', 'getRecorded', 'tempoSeen', 'currentStep', 'lastReport']) {
  const res = await call({ type });
  check(`handler "${type}" responds`, res && res.ok === true, JSON.stringify(res)?.slice(0, 160));
}

// The open-in-Zoho path must survive having no Zoho tab, and must persist a
// report even though activating a tab kills the popup's reply channel.
const settle = async (ms = 300) => new Promise((r) => setTimeout(r, ms));

const opened = await call({
  type: 'openInZoho', date: '2026-08-25',
  issueKeys: ['SS-210', 'LT-7130', 'LT-7132', 'LT-7131'],
});
// It must answer straight away rather than holding the channel for the job.
check('openInZoho acknowledges immediately',
  opened?.ok === true && opened?.data?.started === true, JSON.stringify(opened)?.slice(0, 200));

await settle();
const stored = (await call({ type: 'lastReport' }))?.data;
check('report is published after the detached job',
  stored?.date === '2026-08-25', JSON.stringify(stored)?.slice(0, 160));
check('work items collapsed',
  stored?.workItem === 'SS-210, LT-7130, 7131, 7132', stored?.workItem);
check('filler is never asked to submit', stored?.report?.submitted !== true);
check('filler is injected into the frame holding the calendar',
  filledFrameIds.length > 0 && filledFrameIds.every((ids) => ids?.[0] === 3),
  JSON.stringify(filledFrameIds));
check('step is cleared when the job finishes',
  (await call({ type: 'currentStep' }))?.data === null,
  JSON.stringify((await call({ type: 'currentStep' }))?.data));

// A job that blows up must still leave a readable report behind.
const boom = new Error('kaboom');
const realExec = chrome.scripting.executeScript;
chrome.scripting.executeScript = async () => { throw boom; };
await call({ type: 'openInZoho', date: '2026-08-27', issueKeys: ['SS-9'] });
await settle();
const failed = (await call({ type: 'lastReport' }))?.data;
check('a failing job reports instead of vanishing',
  failed?.date === '2026-08-27' && (failed.report.notes || []).some((n) => /kaboom/.test(n)),
  JSON.stringify(failed)?.slice(0, 200));
chrome.scripting.executeScript = realExec;

// The path that used to hang: a Zoho tab is open but not on Time Tracker, so
// the extension navigates. Zoho routes on the URL hash and fires no load
// event, so this must finish by polling rather than waiting forever.
tabState.tabs = [{ id: 7, windowId: 1, status: 'complete', url: 'https://people.zoho.com/scimus/zp#home' }];
tabState.updates = [];
const started = Date.now();
const navigated = await Promise.race([
  call({ type: 'openInZoho', date: '2026-08-26', issueKeys: ['SS-1'] }),
  new Promise((r) => setTimeout(() => r({ ok: false, error: 'HUNG' }), 10000)),
]);
check('navigating to Time Tracker does not hang', navigated?.ok === true, navigated?.error);
await settle(600);
check('finished promptly', Date.now() - started < 5000, `${Date.now() - started}ms`);
check('activated the tab before doing anything else',
  tabState.updates[0]?.active === true, JSON.stringify(tabState.updates));
check('navigated to the configured URL',
  tabState.updates.some((u) => /timetracker/.test(u.url || '')), JSON.stringify(tabState.updates));

// A stalled page must surface as an error, never as an endless spinner.
tabState.tabs = [{ id: 8, windowId: 1, status: 'loading', url: 'https://people.zoho.com/scimus/zp#home' }];
await call({ type: 'openInZoho', date: '2026-08-28', issueKeys: ['SS-1'] });
await settle(16000);
const stalled = (await call({ type: 'lastReport' }))?.data;
check('a stalled page still fills, and says so',
  stalled?.date === '2026-08-28' && (stalled.report?.notes || []).some((n) => /still loading/i.test(n)),
  JSON.stringify(stalled)?.slice(0, 220));
tabState.tabs = [];

const { BUILD } = await import('../src/version.js');
const pong = await call({ type: 'ping' });
check('ping reports the build the popup checks against',
  pong?.data?.build === BUILD, JSON.stringify(pong));
check('ping lists every handler the popup calls',
  ['openInZoho', 'currentStep', 'lastReport', 'clearBadge', 'preview', 'status']
    .every((h) => pong?.data?.handlers?.includes(h)),
  JSON.stringify(pong?.data?.handlers));

const unknown = await call({ type: 'nope' });
check('unknown handler is refused, not hung', unknown.ok === false);

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
