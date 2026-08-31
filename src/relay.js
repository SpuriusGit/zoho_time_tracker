// Runs a fetch inside one of your open tabs instead of from the service
// worker. Same-origin requests carry session cookies and CSRF state exactly
// the way the real UI does, which SameSite rules can otherwise strip from a
// background request.

export async function findTab(patterns) {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: patterns });
  } catch {
    return null;
  }
  return tabs.find((t) => t.status === 'complete') || tabs[0] || null;
}

/** Resolve once the tab reports status 'complete', or after `timeout`. */
export function waitForComplete(tabId, timeout = 15000) {
  return new Promise((resolve) => {
    const done = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        chrome.tabs.onUpdated.removeListener(done);
        resolve(true);
      }
    };
    chrome.tabs.onUpdated.addListener(done);
    setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(done);
      resolve(false);
    }, timeout);
  });
}

/** Open a background tab and wait for it to finish loading. */
export async function openTab(url, { active = false } = {}) {
  const tab = await chrome.tabs.create({ url, active });
  await waitForComplete(tab.id);
  return tab;
}

/**
 * @returns {{status:number, ok:boolean, text:string}}
 * @throws if the tab cannot be scripted (protected page, tab closed, …)
 */
export async function relayFetch(tabId, req) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'ISOLATED',
    args: [req],
    func: async ({ url, method, headers, body }) => {
      try {
        const res = await fetch(url, {
          method,
          headers,
          body: body ?? undefined,
          credentials: 'include',
        });
        return { status: res.status, ok: res.ok, text: await res.text() };
      } catch (e) {
        return { status: 0, ok: false, text: '', error: String(e?.message || e) };
      }
    },
  });

  const result = injection?.result;
  if (!result) throw new Error('Could not run the request inside the tab.');
  if (result.error) throw new Error(`Request failed inside the tab: ${result.error}`);
  return result;
}

/**
 * Send `req` through a matching tab when one exists, falling back to a direct
 * background fetch. `openIfMissing` opens a tab when none is available.
 */
export async function request(req, { patterns, openIfMissing = null } = {}) {
  let tab = patterns ? await findTab(patterns) : null;
  if (!tab && openIfMissing) tab = await openTab(openIfMissing);

  if (tab?.id != null) {
    try {
      return await relayFetch(tab.id, req);
    } catch {
      // Fall through to the direct request below.
    }
  }

  const res = await fetch(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body ?? undefined,
    credentials: 'include',
  });
  return { status: res.status, ok: res.ok, text: await res.text() };
}
