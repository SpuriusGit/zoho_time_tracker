// "Safe capture": learn Zoho's add-time-log request without letting it happen.
//
// While armed, a declarativeNetRequest rule blocks XHR POST/PUT to Zoho, so
// pressing Save in the Zoho modal produces the request we want to record but
// never reaches the server — no time log is created. The rule is removed as
// soon as one request is captured.

const RULE_ID = 1001;

export async function arm() {
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [RULE_ID],
    addRules: [{
      id: RULE_ID,
      priority: 1,
      action: { type: 'block' },
      condition: {
        requestDomains: ['zoho.com', 'zoho.eu'],
        requestMethods: ['post', 'put'],
        // Deliberately not main_frame/sub_frame: blocking a navigation would
        // break the page rather than just the save.
        resourceTypes: ['xmlhttprequest', 'other'],
      },
    }],
  });
}

export async function disarm() {
  await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: [RULE_ID] });
}

export async function isArmed() {
  const rules = await chrome.declarativeNetRequest.getDynamicRules();
  return rules.some((r) => r.id === RULE_ID);
}
