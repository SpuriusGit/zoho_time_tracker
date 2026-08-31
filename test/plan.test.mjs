import { buildPlan, distribute, addDays, formatHours } from '../src/plan.js';

let fails = 0;
const check = (name, cond, extra) => {
  if (!cond) { fails++; console.log('FAIL', name, extra ?? ''); }
  else console.log('  ok', name);
};

// 1. Uneven split still sums to exactly 8h
const wl = [
  { date: '2026-08-24', issueKey: 'AB-1', seconds: 3600 },
  { date: '2026-08-24', issueKey: 'AB-2', seconds: 5400 },
  { date: '2026-08-24', issueKey: 'AB-3', seconds: 900 },
];
let plan = buildPlan(wl, { targetHoursPerDay: 8, roundToMinutes: 15 });
let day = plan[0];
let sum = day.entries.reduce((s, e) => s + e.planned, 0);
check('sums to 8h', sum === 8 * 3600, sum);
check('all on 15-min grid', day.entries.every(e => e.planned % 900 === 0));
console.log('   ', day.entries.map(e => `${e.issueKey}=${formatHours(e.planned)}`).join(' '));

// 2. Tiny sliver of work must not vanish
plan = buildPlan([
  { date: '2026-08-24', issueKey: 'A', seconds: 28800 },
  { date: '2026-08-24', issueKey: 'B', seconds: 60 },
], { roundToMinutes: 15 });
day = plan[0];
check('no zero entries', day.entries.every(e => e.planned > 0), JSON.stringify(day.entries.map(e=>[e.issueKey,e.planned])));
check('still 8h', day.entries.reduce((s,e)=>s+e.planned,0) === 28800);
console.log('   ', day.entries.map(e => `${e.issueKey}=${formatHours(e.planned)}`).join(' '));

// 3. Single issue gets the whole day
plan = buildPlan([{ date: '2026-08-24', issueKey: 'A', seconds: 1234 }], { roundToMinutes: 15 });
check('single issue = 8h', plan[0].entries[0].planned === 28800, plan[0].entries[0].planned);

// 4. Many issues, 15-min grid, 8h  (7 issues can't all fit above 15min? they can: 32 slots)
plan = buildPlan(Array.from({length:7},(_,i)=>({date:'2026-08-24',issueKey:'I'+i,seconds:100*(i+1)})), { roundToMinutes: 15 });
sum = plan[0].entries.reduce((s,e)=>s+e.planned,0);
check('7 issues sum 8h', sum === 28800, sum);
check('7 issues none zero', plan[0].entries.every(e=>e.planned>=900));
console.log('   ', plan[0].entries.map(e => `${e.issueKey}=${formatHours(e.planned)}`).join(' '));

// 5. Pathological: more issues than 15-min slots is impossible; use 1-min step
plan = buildPlan(Array.from({length:40},(_,i)=>({date:'2026-08-24',issueKey:'I'+i,seconds:60})), { roundToMinutes: 1 });
sum = plan[0].entries.reduce((s,e)=>s+e.planned,0);
check('40 issues sum 8h', sum === 28800, sum);

// 6. Multiple days grouped separately + same issue merged
plan = buildPlan([
  { date: '2026-08-24', issueKey: 'A', seconds: 3600 },
  { date: '2026-08-24', issueKey: 'A', seconds: 3600 },
  { date: '2026-08-25', issueKey: 'B', seconds: 3600 },
], { roundToMinutes: 15 });
check('two days', plan.length === 2);
check('merged same issue', plan[0].entries.length === 1);
check('each day 8h', plan.every(d => d.entries.reduce((s,e)=>s+e.planned,0) === 28800));

// 7. Day stepping
check('next day', addDays('2026-08-25', 1) === '2026-08-26');
check('prev day across month', addDays('2026-09-01', -1) === '2026-08-31');

// 8. Empty day dropped
check('zero-second day dropped', buildPlan([{date:'2026-08-24',issueKey:'A',seconds:0}]).length === 0);

// 9. Non-grid daily target must still terminate and sum exactly
plan = buildPlan([
  { date: '2026-08-24', issueKey: 'A', seconds: 3600 },
  { date: '2026-08-24', issueKey: 'B', seconds: 1800 },
], { targetHoursPerDay: 8.1, roundToMinutes: 15 });
sum = plan[0].entries.reduce((s, e) => s + e.planned, 0);
check('8.1h target sums exactly', sum === Math.round(8.1 * 3600), sum);

// 10. Odd target with a single entry
plan = buildPlan([{ date: '2026-08-24', issueKey: 'A', seconds: 60 }],
  { targetHoursPerDay: 7.3, roundToMinutes: 30 });
check('7.3h single entry', plan[0].entries[0].planned === Math.round(7.3 * 3600),
  plan[0].entries[0].planned);

// 11. Half-day target
plan = buildPlan([
  { date: '2026-08-24', issueKey: 'A', seconds: 100 },
  { date: '2026-08-24', issueKey: 'B', seconds: 100 },
  { date: '2026-08-24', issueKey: 'C', seconds: 100 },
], { targetHoursPerDay: 4, roundToMinutes: 15 });
sum = plan[0].entries.reduce((s, e) => s + e.planned, 0);
check('4h three-way sums exactly', sum === 4 * 3600, sum);
console.log('   ', plan[0].entries.map(e => `${e.issueKey}=${formatHours(e.planned)}`).join(' '));

// 12. Day stepping across month, year and DST boundaries
check('addDays forward', addDays('2026-08-25', 1) === '2026-08-26');
check('addDays back', addDays('2026-08-25', -1) === '2026-08-24');
check('month boundary', addDays('2026-08-31', 1) === '2026-09-01', addDays('2026-08-31', 1));
check('year boundary', addDays('2026-12-31', 1) === '2027-01-01', addDays('2026-12-31', 1));
check('leap day', addDays('2028-02-28', 1) === '2028-02-29', addDays('2028-02-28', 1));
// EU DST switches on the last Sunday of March/October; local time must not slip a day.
check('spring DST', addDays('2026-03-28', 1) === '2026-03-29', addDays('2026-03-28', 1));
check('autumn DST', addDays('2026-10-24', 1) === '2026-10-25', addDays('2026-10-24', 1));
check('week step via addDays', addDays('2026-08-24', 7) === '2026-08-31');

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
