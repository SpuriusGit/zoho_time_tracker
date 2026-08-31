import { detectDateFormat, formatDate, detectDurationFormat, formatDuration,
         guessMapping, buildParams, extractOptions } from '../src/zoho.js';

let fails = 0;
const eq = (name, got, want) => {
  const a = JSON.stringify(got), b = JSON.stringify(want);
  if (a !== b) { fails++; console.log('FAIL', name, '\n   got ', a, '\n   want', b); }
  else console.log('  ok', name);
};

// --- date format detection ---
eq('iso', detectDateFormat('2026-08-25'), 'yyyy-MM-dd');
eq('day-first unambiguous', detectDateFormat('25-08-2026'), 'dd-MM-yyyy');
eq('month-first unambiguous', detectDateFormat('08/25/2026'), 'MM/dd/yyyy');
eq('ambiguous -> day first', detectDateFormat('05/08/2026'), 'dd/MM/yyyy');
eq('single digit', detectDateFormat('5-8-2026'), 'dd-MM-yyyy');
eq('named month', detectDateFormat('25-Aug-2026'), 'dd-MMM-yyyy');
eq('unknown fallback', detectDateFormat('gibberish'), 'dd-MM-yyyy');

// round-trip: detected format must reproduce the recorded sample
for (const sample of ['2026-08-25','25-08-2026','08/25/2026','25-Aug-2026','2026/08/25']) {
  const f = detectDateFormat(sample);
  const rt = formatDate('2026-08-25', f);
  eq(`round-trip ${sample} (${f})`, rt, sample.replace(/\b(\d)\b/g, '0$1'));
}

// --- duration ---
eq('hh:mm detect', detectDurationFormat('08:00'), 'hh:mm');
eq('decimal detect', detectDurationFormat('8.5'), 'decimal');
eq('minutes detect', detectDurationFormat('480'), 'minutes');
eq('hh:mm fmt', formatDuration(4*3600+45*60, 'hh:mm'), '04:45');
eq('decimal fmt', formatDuration(4*3600+45*60, 'decimal'), '4.75');
eq('minutes fmt', formatDuration(4*3600+45*60, 'minutes'), '285');

// --- mapping guess on a realistic Zoho payload ---
const params = {
  workDate: '25-08-2026', hours: '08:00', jobId: '12345', projectId: '999',
  description: 'worked', billingStatus: 'billable', user: 'me@x.com',
};
const m = guessMapping(params);
eq('guess date', m.workDate, 'date');
eq('guess hours', m.hours, 'hours');
eq('guess workItem', m.jobId, 'workItem');
eq('guess project', m.projectId, 'project');
eq('guess description', m.description, 'description');
eq('untouched param ignored', m.billingStatus, 'ignore');

// --- buildParams replays untouched fields and substitutes ours ---
const tpl = { url: 'x', method: 'POST', bodyType: 'form', params };
const built = buildParams(tpl, m, {
  date: '2026-09-01', seconds: 3*3600 + 30*60, project: '777',
  workItem: 'AB-42', description: 'new work',
});
eq('date substituted', built.workDate, '01-09-2026');
eq('hours substituted', built.hours, '03:30');
eq('project substituted', built.projectId, '777');
eq('workItem substituted', built.jobId, 'AB-42');
eq('ignored field replayed', built.billingStatus, 'billable');
eq('user replayed', built.user, 'me@x.com');

// split hours/minutes payloads
const split = { logDate: '2026-08-25', hrs: '8', mins: '0', taskId: 'T1' };
const m2 = guessMapping(split);
eq('split: mins role', m2.mins, 'minutes');
eq('split: hrs role', m2.hrs, 'hours');
const b2 = buildParams({ params: split }, m2, { date: '2026-09-01', seconds: 3*3600+30*60 });
eq('split hours', b2.hrs, '3');
eq('split minutes', b2.mins, '30');

// --- option extraction from assorted JSON shapes ---
eq('flat list', extractOptions([{ id: '1', name: 'Alpha' }, { id: '2', name: 'Beta' }]),
   [{ id: '1', name: 'Alpha' }, { id: '2', name: 'Beta' }]);
eq('nested + prefixed ids',
   extractOptions({ response: { result: [{ projectId: '9', projectName: 'Zoho App', clientId: '3' }] } }),
   [{ id: '9', name: 'Zoho App' }]);
eq('no match', extractOptions({ a: 1, b: 'x' }), []);

// cycles must not hang
const cyc = { list: [{ id: '1', name: 'A' }] }; cyc.self = cyc;
eq('cycle safe', extractOptions(cyc), [{ id: '1', name: 'A' }]);

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
