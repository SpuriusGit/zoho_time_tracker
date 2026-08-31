// Turns raw Tempo worklogs into the set of Zoho time logs to create.

/** yyyy-MM-dd for a Date, in local time (Tempo dates are already plain dates). */
export function isoDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** yyyy-MM-dd shifted by n days. */
export function addDays(from, days) {
  const d = new Date(from + 'T00:00:00');
  d.setDate(d.getDate() + days);
  return isoDate(d);
}

/**
 * Distribute `targetSeconds` across entries proportionally to their tracked
 * time, rounded to `stepSeconds`, with the rounding drift absorbed by the
 * largest entry so the day always sums to exactly the target.
 */
export function distribute(entries, targetSeconds, stepSeconds) {
  const total = entries.reduce((s, e) => s + e.seconds, 0);
  if (total <= 0) return [];

  const scaled = entries.map((e) => ({
    ...e,
    exact: (e.seconds / total) * targetSeconds,
  }));

  let assigned = scaled.map((e) => ({
    ...e,
    planned: Math.round(e.exact / stepSeconds) * stepSeconds,
  }));

  // Never drop an entry to zero: give it one step, taken from the drift pass.
  assigned = assigned.map((e) => (e.planned === 0 ? { ...e, planned: stepSeconds } : e));

  // Push the rounding drift onto the biggest entries that can absorb it, one
  // step at a time. The last chunk may be smaller than a step when the daily
  // target is not itself a multiple of the step, which also guarantees the
  // loop terminates; `guard` covers the case where nothing can absorb more.
  let drift = targetSeconds - assigned.reduce((s, e) => s + e.planned, 0);
  let guard = assigned.length * 4 + 8;
  while (drift !== 0 && guard-- > 0) {
    const step = drift > 0 ? Math.min(stepSeconds, drift) : Math.max(-stepSeconds, drift);
    const order = [...assigned].sort((a, b) => b.planned - a.planned);
    const target = order.find((e) => e.planned + step >= stepSeconds);
    if (!target) break;
    target.planned += step;
    drift -= step;
  }

  return assigned.map(({ exact, ...e }) => e);
}

/**
 * @param worklogs [{ date, issueKey, issueSummary, seconds, description }]
 * @returns [{ date, totalSeconds, entries: [{issueKey, seconds, planned, ...}] }]
 */
export function buildPlan(worklogs, { targetHoursPerDay = 8, roundToMinutes = 15 } = {}) {
  const targetSeconds = Math.round(targetHoursPerDay * 3600);
  const stepSeconds = Math.max(60, Math.round(roundToMinutes * 60));

  const byDate = new Map();
  for (const w of worklogs) {
    if (!byDate.has(w.date)) byDate.set(w.date, new Map());
    const byIssue = byDate.get(w.date);
    const key = w.issueKey || '(no issue)';
    const prev = byIssue.get(key);
    if (prev) {
      prev.seconds += w.seconds;
      if (w.description && !prev.descriptions.includes(w.description)) {
        prev.descriptions.push(w.description);
      }
    } else {
      byIssue.set(key, {
        issueKey: key,
        issueId: w.issueId,
        issueSummary: w.issueSummary || '',
        seconds: w.seconds,
        descriptions: w.description ? [w.description] : [],
      });
    }
  }

  return [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, byIssue]) => {
      const entries = [...byIssue.values()].sort((a, b) => b.seconds - a.seconds);
      return {
        date,
        trackedSeconds: entries.reduce((s, e) => s + e.seconds, 0),
        entries: distribute(entries, targetSeconds, stepSeconds),
      };
    })
    .filter((d) => d.entries.length > 0);
}

export function formatHours(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return `${h}:${String(m).padStart(2, '0')}`;
}

export function formatDecimalHours(seconds) {
  return (seconds / 3600).toFixed(2);
}
