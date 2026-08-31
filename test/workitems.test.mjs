import { formatWorkItems } from '../src/workitems.js';

let fails = 0;
const eq = (name, got, want) => {
  if (got !== want) { fails++; console.log('FAIL', name, '\n   got ', got, '\n   want', want); }
  else console.log('  ok', name);
};

// The example from the brief: consecutive LT keys collapse to bare numbers.
eq('brief example',
  formatWorkItems(['SS-210', 'LT-7130', 'LT-7131', 'LT-7132']),
  'SS-210, LT-7130, 7131, 7132');

// Real popup order (sorted by tracked time) must still group and sort.
eq('regroups out-of-order input',
  formatWorkItems(['SS-210', 'LT-7130', 'LT-7132', 'LT-7131', 'SS-204', 'LM-820']),
  'SS-204, 210, LT-7130, 7131, 7132, LM-820');

eq('single key', formatWorkItems(['SS-210']), 'SS-210');
eq('no shared prefixes', formatWorkItems(['A-1', 'B-2']), 'A-1, B-2');
eq('duplicates dropped', formatWorkItems(['SS-1', 'SS-1', 'SS-2']), 'SS-1, 2');
eq('empty', formatWorkItems([]), '');
eq('nulls skipped', formatWorkItems(['SS-1', null, undefined, '']), 'SS-1');
eq('unparsable key kept verbatim', formatWorkItems(['SS-1', '#12345']), 'SS-1, #12345');
eq('numeric-looking prefix', formatWorkItems(['AB1-9', 'AB1-10']), 'AB1-9, 10');
eq('numeric sort not lexicographic', formatWorkItems(['X-9', 'X-10', 'X-100']), 'X-9, 10, 100');
eq('compress off', formatWorkItems(['SS-1', 'SS-2'], { compress: false }), 'SS-1, SS-2');
eq('prefix order follows first appearance',
  formatWorkItems(['LM-820', 'SS-204', 'SS-203']), 'LM-820, SS-203, 204');

console.log(fails ? `\n${fails} FAILED` : '\nall passed');
process.exit(fails ? 1 : 0);
