// Fills Zoho's "Add Time Log" modal. Injected wholesale by chrome.scripting,
// so it must stay self-contained: no imports, no closure over module scope.
//
// It never submits. The last step is deliberately left to the human.

/**
 * Read-only look at one frame: does it hold the time-tracker calendar, is the
 * requested day on screen, is a modal already open. Injected on its own into
 * every frame so the caller can pick the right frame before anything is
 * clicked — Zoho People renders the module inside an iframe.
 */
export function probeZohoTimeLog(dayAttr) {
  const dialogSelector = '[role="dialog"], .zpDialog, .dialogBox, .modal, .ui-dialog';
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };

  const cells = [...document.querySelectorAll('td[date]')];
  const addButtons = document.querySelectorAll('a.ZPcalvw-addbtn, .ZPcalvw-addbtn');

  return {
    url: location.href,
    hasDialog: [...document.querySelectorAll(dialogSelector)].some(visible),
    hasDay: cells.some((td) => td.getAttribute('date') === dayAttr),
    dayCells: cells.length,
    addButtons: addButtons.length,
  };
}

export async function fillZohoTimeLog(values) {
  const { hours, projectName, jobName, workItem, dateCandidates, dayAttr } = values;
  const notes = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function waitFor(fn, timeout = 8000, interval = 50) {
    const deadline = Date.now() + timeout;
    for (;;) {
      try {
        const v = fn();
        if (v) return v;
      } catch { /* keep polling */ }
      if (Date.now() > deadline) return null;
      await sleep(interval);
    }
  }

  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const s = getComputedStyle(el);
    return s.visibility !== 'hidden' && s.display !== 'none';
  };

  /** Every bit of text that might name this field. */
  function describe(el) {
    const bits = [
      el.getAttribute('aria-label'), el.getAttribute('placeholder'),
      el.getAttribute('name'), el.getAttribute('id'),
      el.getAttribute('title'), el.getAttribute('data-id'),
    ];
    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl) bits.push(lbl.textContent);
    }
    const wrapLabel = el.closest('label');
    if (wrapLabel) bits.push(wrapLabel.textContent);
    // Zoho commonly renders the caption as a sibling block above the control.
    let node = el.parentElement;
    for (let i = 0; i < 3 && node; i++, node = node.parentElement) {
      const first = node.firstElementChild;
      if (first && first !== el && first.textContent && first.textContent.length < 40) {
        bits.push(first.textContent);
      }
    }
    return bits.filter(Boolean).join(' | ').toLowerCase();
  }

  function fieldsIn(root) {
    return [...root.querySelectorAll('input, select, textarea, [contenteditable="true"]')]
      .filter(visible)
      .filter((el) => el.type !== 'hidden' && !el.disabled && !el.readOnly);
  }

  /**
   * The widget above hides its real <input>, so a plain field lookup finds
   * nothing. Given the input's id, return the visible listbox that drives it.
   */
  function findPicker(ids) {
    for (const id of ids) {
      const container = document.getElementById(`${id}-container`);
      if (container && visible(container)) return container;
      const el = document.getElementById(id);
      const sibling = el?.parentElement?.querySelector('[role="listbox"], [role="combobox"], .zselectbox');
      if (sibling && visible(sibling)) return sibling;
    }
    return null;
  }

  function findField(root, { ids = [], patterns = [], reject = null }) {
    // Zoho's read-only panel uses ids like #viewworkitemid, so the edit form
    // very likely uses the same names without the "view" prefix. Try those
    // first; label matching is the fallback for when it does not.
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el && visible(el) && !el.disabled) return el;
    }
    const all = fieldsIn(root);
    for (const re of patterns) {
      const hit = all.find((el) => {
        const d = describe(el);
        return re.test(d) && !(reject && reject.test(d));
      });
      if (hit) return hit;
    }
    return null;
  }

  const readValue = (el) => (el.isContentEditable ? el.textContent : el.value) || '';

  /**
   * Fill a plain text field, trying each rendering until one sticks. A field
   * that already holds a value (Zoho's hours box starts at 00:00) only counts
   * as filled once that value actually changes.
   */
  async function fillText(el, candidates) {
    const before = readValue(el).trim();
    if (before && before === String(candidates[0]).trim()) return before;
    for (const candidate of candidates) {
      setValue(el, candidate);
      // Frameworks echo the value back a tick or two later; poll for it
      // instead of paying a flat wait per candidate.
      const now = await waitFor(() => {
        const v = readValue(el).trim();
        return v && v !== before ? v : null;
      }, 400, 40);
      if (now) return now;
    }
    return null;
  }

  /**
   * Zoho's dropdowns are a custom widget: a hidden <input id="projectid"> next
   * to a <div id="projectid-container" role="listbox"> that carries the chosen
   * label in its title. The options only exist in the DOM while it is open.
   */
  async function chooseZSelect(container, wanted) {
    const label = () => (container.getAttribute('title') || container.textContent || '').trim();
    const same = (a, b) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();
    if (same(label(), wanted)) return label();

    hardClick(container);

    // The open list is portalled to the end of <body>. Pin it down before
    // reading options: a document-wide search for `li` would happily match
    // some unrelated list that mentions the same name.
    const owned = container.getAttribute('aria-owns');
    const listRoot = await waitFor(() => {
      const byId = owned && document.getElementById(owned);
      if (byId && visible(byId)) return byId;
      const lists = [...document.querySelectorAll(
        '.zselectbox__list, .zselectbox__dropdown, [role="listbox"], ul[id$="-listbox"]'
      )].filter((el) => visible(el) && el !== container && !container.contains(el));
      return lists.pop() || null;
    }, 3000, 100) || document;

    // Long lists are virtualised behind a search box; typing narrows them.
    const search = [...listRoot.querySelectorAll('input[type="text"], input:not([type])')].find(visible);
    if (search) setValue(search, wanted);

    const optionSelector = '[role="option"], li, .zselectbox__option, .zselectbox__listitem';
    const option = await waitFor(() => {
      const rows = [...listRoot.querySelectorAll(optionSelector)].filter(visible);
      return rows.find((r) => same(r.textContent, wanted))
        || rows.find((r) => r.textContent.toLowerCase().includes(wanted.toLowerCase()));
    }, 5000);

    if (!option) {
      // Leave the page as we found it rather than with a list hanging open.
      document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Escape' }));
      return null;
    }
    hardClick(option);
    await waitFor(() => same(label(), wanted), 3000, 40);
    return label() || wanted;
  }

  /** Pick a value in either a <select> or a Zoho custom combobox. */
  async function chooseOption(el, wanted) {
    if (el.tagName === 'SELECT') {
      const opt = [...el.options].find((o) => o.textContent.trim() === wanted)
        || [...el.options].find((o) => o.textContent.toLowerCase().includes(wanted.toLowerCase()));
      if (!opt) return null;
      el.value = opt.value;
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return opt.textContent.trim();
    }
    el.click();
    setValue(el, wanted);
    await sleep(150);
    const optionSelector =
      '[role="option"], li, .option, .selectOption, .ui-menu-item, .zpl_optn, .zpl_lstitm';
    const match = await waitFor(() => {
      const rows = [...document.querySelectorAll(optionSelector)].filter(visible);
      return rows.find((r) => r.textContent.trim() === wanted)
        || rows.find((r) => r.textContent.toLowerCase().includes(wanted.toLowerCase()));
    }, 5000);
    if (!match) return null;
    match.click();
    await sleep(120);
    return match.textContent.trim();
  }

  function setValue(el, value) {
    if (el.isContentEditable) {
      el.focus();
      el.textContent = value;
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      return;
    }
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype
      : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    el.focus();
    setter.call(el, value);
    // Frameworks listen for these rather than for a raw property write.
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'a' }));
  }

  /**
   * Zoho fires its handlers off delegated jQuery listeners, and the per-day
   * "+" only becomes visible on hover, so a bare .click() on a hidden element
   * is not always enough. Drive the full pointer sequence instead.
   */
  function hardClick(el) {
    el.scrollIntoView({ block: 'center' });
    for (const type of ['pointerover', 'mouseover', 'pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      const Ctor = type.startsWith('pointer') && typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window }));
    }
  }

  /**
   * Fallback for the list view, which has one global button instead of a
   * per-day "+". Scored rather than matched exactly so a nav link reading
   * "Time Logs" never outranks an "Add Time Log" button.
   */
  function addCandidates() {
    const EXACT = /^(\+|add|\+\s*add|new|log\s*time|додати|новий)$/i;
    const els = [...document.querySelectorAll(
      'button, a, [role="button"], .btn, [onclick], input[type="button"], input[type="submit"]'
    )].filter(visible)
      // The calendar's per-day "+" buttons are handled by date above; picking
      // one here would log the time against the wrong day.
      .filter((el) => !el.closest('.ZPcalvw-addbtn'));

    return els.map((el) => {
      const text = (el.textContent || el.value || '').replace(/\s+/g, ' ').trim();
      const meta = [el.getAttribute('aria-label'), el.getAttribute('title'), el.id,
        el.getAttribute('data-id'), el.className].filter(Boolean).join(' ');
      const both = `${text} ${meta}`;
      let score = 0;
      if (/add\s*time\s*log|addtimelog/i.test(both)) score += 3;
      if (/log\s*time|add\s*entry|add\s*time|додати\s*час/i.test(both)) score += 2;
      if (EXACT.test(text)) score += 2;
      if (/time\s*log/i.test(meta)) score += 1;
      return { el, score, label: text || meta.slice(0, 40) };
    }).filter((c) => c.score > 0).sort((a, b) => b.score - a.score);
  }

  /** The month on screen, as "M-YYYY", read off the day cells themselves. */
  function shownMonth() {
    const first = document.querySelector('td[date]');
    if (!first) return null;
    const [m, , y] = first.getAttribute('date').split('-').map(Number);
    return { m, y, index: y * 12 + m };
  }

  /**
   * Page the calendar to the month holding `dayAttr`. The header text is
   * localised ("Сер 2026"), so the distance is measured from the day cells
   * and walked one click at a time.
   */
  async function goToMonth() {
    const [tm, , ty] = dayAttr.split('-').map(Number);
    const want = ty * 12 + tm;

    for (let i = 0; i < 24; i++) {
      const now = shownMonth();
      if (!now || now.index === want) return true;
      const back = now.index > want;
      const btn = document.getElementById(back ? 'cl_goToPreviousBtn' : 'cl_goToNextBtn');
      if (!btn) return false;
      hardClick(btn);
      // The grid is replaced wholesale, so wait for the month to actually move
      // rather than for any particular element.
      const moved = await waitFor(() => shownMonth()?.index !== now.index, 8000, 60);
      if (!moved) return false;
    }
    return false;
  }

  // ---- 1. Open the modal for the requested day -----------------------------
  const dialogSelector = '[role="dialog"], .zpDialog, .dialogBox, .modal, .ui-dialog';
  let dialog = [...document.querySelectorAll(dialogSelector)].find(visible);

  if (!dialog) {
    // The calendar gives every day its own "+" — `<td date="8-26-2026">` holding
    // an `a.ZPcalvw-addbtn`. Clicking that day's button is what opens the modal,
    // and it arrives already pointed at the right date. Note the cell for today
    // drops the .zpcaldays class, so match on the date attribute alone.
    const dayOpener = () => {
      const btn = document.querySelector(`td[date="${dayAttr}"] .ZPcalvw-addbtn`);
      return btn ? { el: btn, label: `+ on ${dayAttr}` } : null;
    };

    // Zoho routes on the URL hash, so the page reports "complete" long before
    // the calendar exists: poll rather than ask once.
    let opener = await waitFor(() => {
      // A calendar that is up but showing another month needs paging, not
      // waiting — say so instead of burning the whole timeout.
      if (!dayOpener() && document.querySelector('td[date]')) return 'wrong-month';
      return dayOpener() || addCandidates()[0] || null;
    }, 15000, 150);

    if (opener === 'wrong-month') {
      const from = shownMonth();
      opener = (await goToMonth()) ? await waitFor(dayOpener, 8000, 60) : null;
      if (!opener) {
        return {
          ok: false,
          opened: false,
          notes: [`The calendar is on ${from ? `${from.m}/${from.y}` : 'another month'} and would not page to ${dayAttr} — switch the month in Zoho and try again.`],
        };
      }
    }

    if (!opener) {
      return {
        ok: false,
        opened: false,
        notes: ['Could not find the day cell or an Add Time Log button on this page.'],
      };
    }

    hardClick(opener.el);
    dialog = await waitFor(() => [...document.querySelectorAll(dialogSelector)].find(visible), 8000);
    if (!dialog) {
      notes.push(`Clicked "${opener.label}" but no modal appeared; filling against the whole page instead.`);
      dialog = document.body;
    }
  }

  const scope = dialog || document.body;
  const filled = {};

  // Labels are partly localised (the panel shows "Години", "Статус
  // оплачуваності"), so every pattern carries its Ukrainian form too.
  const FIELDS = {
    date: { ids: ['dateid', 'workdate', 'logdate'], patterns: [/\bdate\b|дата/i], reject: /due|end|created/i },
    project: { ids: ['projectid', 'timelog_projectid'], patterns: [/project\s*name|project|проєкт|проект/i], reject: /sub\s*project/i },
    job: { ids: ['jobid', 'timelog_jobid'], patterns: [/job\s*name|\bjob\b|робота/i], reject: /project|work\s*item/i },
    workItem: { ids: ['workitemid'], patterns: [/work\s*item|робочий\s*елемент|задач/i], reject: /project|\bjob\b/i },
    hours: { ids: ['timelog_hrstime', 'hrsid', 'hoursid'], patterns: [/hour|hrs|duration|time\s*spent|годин/i], reject: /date|from|to\b/i },
  };

  // ---- 2. Date -------------------------------------------------------------
  const dateEl = findField(scope, FIELDS.date);
  if (dateEl) {
    filled.date = await fillText(dateEl, dateCandidates);
    dateEl.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
    if (!filled.date) notes.push('Date field found but would not accept any of the formats tried.');
  } else {
    notes.push('No date field found — set the day manually.');
  }

  // ---- 3. Project ----------------------------------------------------------
  // Project comes first on purpose: switching it repopulates the dependent
  // fields and wipes whatever was already typed into Work Item.
  const projectPicker = findPicker(FIELDS.project.ids);
  if (projectPicker && projectName) {
    filled.project = await chooseZSelect(projectPicker, projectName);
  } else {
    const projectEl = findField(scope, FIELDS.project);
    if (projectEl && projectName) filled.project = await chooseOption(projectEl, projectName);
    else if (!projectEl) notes.push('No project field found — pick the project manually.');
  }
  if (projectName && !filled.project) {
    notes.push(`Could not select project "${projectName}" — pick it manually.`);
  }

  // ---- 4. Job name ---------------------------------------------------------
  // Job Name is a separate required field from Work Item, and picking the
  // project repopulates its options, so it is set after the project.
  const jobPicker = findPicker(FIELDS.job.ids);
  if (jobPicker && jobName) {
    filled.job = await chooseZSelect(jobPicker, jobName);
  } else {
    const jobEl = findField(scope, FIELDS.job);
    if (jobEl && jobName) filled.job = await chooseOption(jobEl, jobName);
    else if (!jobEl) notes.push('No job name field found — pick it manually.');
  }
  if (jobName && !filled.job) notes.push(`Could not select job "${jobName}" — pick it manually.`);

  // ---- 5. Work item --------------------------------------------------------
  const itemEl = findField(scope, FIELDS.workItem);
  if (itemEl) {
    filled.workItem = await fillText(itemEl, [workItem]);
    if (!filled.workItem) notes.push('Work item field found but stayed empty.');
  } else {
    notes.push('No work item field found — paste the ticket list manually.');
  }

  // ---- 6. Hours ------------------------------------------------------------
  const hoursEl = findField(scope, FIELDS.hours);
  if (hoursEl) {
    filled.hours = await fillText(hoursEl, [hours.hhmm, hours.decimal, hours.whole]);
    // The box starts at 00:00 and only commits the typed value on blur.
    hoursEl.dispatchEvent(new Event('blur', { bubbles: true }));
    hoursEl.dispatchEvent(new Event('focusout', { bubbles: true }));
    if (!filled.hours) notes.push('Hours field found but would not accept a value.');
  } else {
    notes.push('No hours field found — enter the total manually.');
  }

  return {
    ok: Object.keys(filled).length > 0,
    opened: true,
    filled,
    notes,
    // Never submitted on purpose: the user presses Save.
    submitted: false,
  };
}
