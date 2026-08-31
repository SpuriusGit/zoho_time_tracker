// Formats the day's Jira keys the way they go into Zoho's Work Item field.
//
// Keys sharing a project prefix collapse: the prefix is written once on the
// first key of the group and later keys of that group are bare numbers, e.g.
//   SS-210, LT-7130, LT-7131, LT-7132  ->  "SS-210, LT-7130, 7131, 7132"

const KEY_RE = /^([A-Za-z][A-Za-z0-9]*)-(\d+)$/;

export function formatWorkItems(issueKeys, { compress = true } = {}) {
  const keys = [...new Set((issueKeys || []).filter(Boolean))];
  if (!compress) return keys.join(', ');

  const groups = new Map(); // prefix -> numbers, in order of first appearance
  const loose = [];         // anything that is not PREFIX-NUMBER

  for (const key of keys) {
    const m = key.match(KEY_RE);
    if (!m) {
      loose.push(key);
      continue;
    }
    const [, prefix, num] = m;
    if (!groups.has(prefix)) groups.set(prefix, []);
    groups.get(prefix).push(Number(num));
  }

  const parts = [];
  for (const [prefix, numbers] of groups) {
    numbers.sort((a, b) => a - b);
    parts.push(`${prefix}-${numbers[0]}`, ...numbers.slice(1).map(String));
  }
  return [...parts, ...loose].join(', ');
}
