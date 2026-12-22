'use strict';

// The two alarm tables' ordering is plain JS inside a ui_template, so it is
// runnable - and worth running. Several of its decisions have real failure
// modes that reading the source does not catch: Level must sort by SEVERITY
// (a string sort reads right only by accident - A-Z gives CRITICAL, WARNING,
// WATCH, which is severity descending), a tie on any column must break
// newest-first, and Alarm History must sort its WHOLE list before paging -
// sorting the visible page reorders ten rows, leaves the other 390 where
// they were, and looks like it worked.
//
// Both scripts are loaded straight out of flows_BBT.json, so this pins the
// deployable artifact rather than a copy. The two templates necessarily hold
// separate copies of the comparator (a ui_template cannot require() a
// module), so the shared constant is pinned equal across them.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const FLOWS = path.join(__dirname, '..', 'flows', 'flows_BBT.json');
const ACTIVE = '24acd52109175c6b'; // Active Alarms UI
const HISTORY = '180eeb72d29409ed'; // Alarm History

function template(id) {
  const flows = JSON.parse(fs.readFileSync(FLOWS, 'utf8'));
  const n = flows.find((x) => x.id === id);
  assert.ok(n, `ui_template ${id} is missing from the flow`);
  return n.format;
}

/** Run a template's <script> body against a stub Angular scope. */
function boot(id) {
  const fmt = template(id);
  const m = fmt.match(/<script>\s*\(function\(scope\)\{([\s\S]*?)\}\)\(scope\);\s*<\/script>/);
  assert.ok(m, `could not locate the IIFE in ${id}`);

  const sent = [];
  const saved = [];
  const scope = {
    send: (msg) => sent.push(msg),
    $watch: (expr, fn) => {
      scope._watch = scope._watch || {};
      scope._watch[expr] = fn;
    },
    $on: (ev, fn) => {
      if (ev === '$destroy') scope._onDestroy = fn;
    },
  };

  // The templates register a 10s heartbeat; a real timer would hold Node's
  // event loop open forever. The CSV export reaches for browser globals,
  // which are injected rather than left to throw.
  const noop = () => 0;
  const Blob = function (parts) {
    this.text = parts.join('');
    saved.push(this.text);
  };
  const URL = { createObjectURL: () => 'blob:x', revokeObjectURL: noop };
  const document = { createElement: () => ({ click: noop }) };

  // eslint-disable-next-line no-new-func
  new Function(
    'scope', 'setInterval', 'clearInterval', 'Blob', 'URL', 'document', m[1],
  )(scope, noop, noop, Blob, URL, document);

  scope._saved = saved;
  return { scope, sent };
}

function bootActive() {
  const { scope, sent } = boot(ACTIVE);
  scope._feed = (payload) => scope._watch.msg({ payload });
  scope._ids = () => scope.rows.map((a) => a.instanceId);
  return { scope, sent };
}

function bootHistory() {
  const { scope, sent } = boot(HISTORY);
  scope._feed = (payload) => scope._watch['msg.payload'](payload);
  scope._ids = () => scope.sorted.map((a) => a.instanceId);
  scope._pageIds = () => scope.pagedHistory().map((a) => a.instanceId);
  return { scope, sent };
}

const A = (instanceId, raisedTs, extra = {}) => ({
  instanceId,
  raisedTs,
  level: 'WATCH',
  status: 'ACTIVE_NACK',
  description: '',
  ...extra,
});

const H = (instanceId, clearedTs, extra = {}) => ({
  instanceId,
  raisedTs: clearedTs,
  clearedTs,
  level: 'WATCH',
  description: '',
  joint_id: 'J01',
  zone_name: 'Z1',
  ...extra,
});

// ===================================================================
// Active Alarms
// ===================================================================

test('Active Alarms: default ordering is newest alarm on top', () => {
  const { scope } = bootActive();
  assert.strictEqual(scope.sortKey, 'raisedTs');
  assert.strictEqual(scope.sortDesc, true, 'descending, or the oldest sits on top');

  scope._feed([
    A('old', '2026-12-18T10:20:49.000Z'),
    A('new', '2026-12-19T08:39:56.000Z'),
    A('mid', '2026-12-19T08:00:00.000Z'),
  ]);

  assert.deepStrictEqual(scope._ids(), ['new', 'mid', 'old']);
});

test('Active Alarms: the ng-repeat reads the sorted view, not the raw array', () => {
  const fmt = template(ACTIVE);
  assert.match(fmt, /ng-repeat="a in rows track by a\.instanceId"/);
  assert.ok(
    !/ng-repeat="a in alarms/.test(fmt),
    'repeating over `alarms` again would silently restore the unsorted order',
  );
});

test('Active Alarms: Level sorts by severity, not alphabetically', () => {
  const { scope } = bootActive();
  // Equal timestamps, so only the level decides - and the three names are
  // fed in an order that alphabetical sorting would leave untouched.
  const t = '2026-12-19T08:00:00.000Z';
  scope._feed([
    A('watch', t, { level: 'WATCH' }),
    A('crit', t, { level: 'CRITICAL' }),
    A('warn', t, { level: 'WARNING' }),
  ]);

  scope.sortBy('level');
  assert.strictEqual(scope.sortDesc, true, 'severity should open worst-first');
  assert.deepStrictEqual(scope._ids(), ['crit', 'warn', 'watch']);

  scope.sortBy('level'); // second tap flips it
  assert.deepStrictEqual(scope._ids(), ['watch', 'warn', 'crit']);
});

test('Active Alarms: ties break newest-first on every column', () => {
  const { scope } = bootActive();
  scope._feed([
    A('crit_old', '2026-12-18T01:00:00.000Z', { level: 'CRITICAL', zone_name: 'Z1' }),
    A('crit_new', '2026-12-19T09:00:00.000Z', { level: 'CRITICAL', zone_name: 'Z1' }),
    A('watch_x', '2026-12-19T10:00:00.000Z', { level: 'WATCH', zone_name: 'Z1' }),
  ]);

  scope.sortBy('level');
  assert.deepStrictEqual(
    scope._ids(),
    ['crit_new', 'crit_old', 'watch_x'],
    'the newest CRITICAL must lead its group, not trail it',
  );

  scope.sortBy('zone'); // every row shares a zone: pure tie-break
  assert.deepStrictEqual(scope._ids(), ['watch_x', 'crit_new', 'crit_old']);
});

test('Active Alarms: text columns open A-Z and toggle', () => {
  const { scope } = bootActive();
  const t = '2026-12-19T08:00:00.000Z';
  scope._feed([
    A('b', t, { joint_name: 'Riser bend' }),
    A('a', t, { joint_name: 'Above ACB-8' }),
  ]);

  scope.sortBy('location');
  assert.strictEqual(scope.sortDesc, false, 'names read naturally A-Z');
  assert.deepStrictEqual(scope._ids(), ['a', 'b']);

  scope.sortBy('location');
  assert.deepStrictEqual(scope._ids(), ['b', 'a']);
});

test('Active Alarms: Location falls back to the joint id when unnamed', () => {
  const { scope } = bootActive();
  const t = '2026-12-19T08:00:00.000Z';
  scope._feed([A('z', t, { joint_id: 'J09' }), A('y', t, { joint_id: 'J02' })]);
  scope.sortBy('location');
  assert.deepStrictEqual(scope._ids(), ['y', 'z']);
});

test('Active Alarms: a refresh re-sorts but never clobbers the chosen column', () => {
  const { scope } = bootActive();
  scope._feed([A('a', '2026-12-19T08:00:00.000Z', { level: 'WATCH' })]);
  scope.sortBy('level');
  scope.sortBy('level'); // ascending - a deliberate, unusual choice

  scope._feed([
    A('crit', '2026-12-19T09:00:00.000Z', { level: 'CRITICAL' }),
    A('watch', '2026-12-19T08:00:00.000Z', { level: 'WATCH' }),
  ]);

  assert.strictEqual(scope.sortKey, 'level');
  assert.strictEqual(scope.sortDesc, false);
  assert.deepStrictEqual(scope._ids(), ['watch', 'crit'], 'the 5s refresh reset the sort');
});

test('Active Alarms: a missing or unparseable raisedTs cannot throw or reorder', () => {
  const { scope } = bootActive();
  scope._feed([
    A('good', '2026-12-19T08:00:00.000Z'),
    A('nots', undefined),
    A('junk', 'not-a-date'),
  ]);
  assert.strictEqual(scope.rows.length, 3);
  assert.strictEqual(scope._ids()[0], 'good', 'a real timestamp outranks an absent one');
});

test('Active Alarms: only the sortable headers carry the pointer affordance', () => {
  const fmt = template(ACTIVE);
  for (const k of ['raisedTs', 'location', 'zone', 'level', 'description', 'status']) {
    assert.ok(fmt.includes(`ng-click="sortBy('${k}')"`), `${k} header is not clickable`);
    assert.ok(fmt.includes(`{{arrow('${k}')}}`), `${k} header shows no direction`);
  }
  // '#' is derived from the display order and 'Action' is a button: both
  // must stay plain, and the blanket `th { cursor: pointer }` that used to
  // promise a click on them must stay gone.
  assert.ok(fmt.includes('<th>#</th>'), "'#' should not have become sortable");
  assert.ok(fmt.includes('<th>Action</th>'), "'Action' should not have become sortable");
  assert.match(fmt, /th\.sortable \{\s*cursor: pointer;/);
  assert.ok(
    !/th \{[^}]*cursor: pointer/.test(fmt),
    'the blanket th cursor is back - every header promises a click again',
  );
});

test('Active Alarms: the ACK button still reaches the backend from a sorted row', () => {
  const { scope, sent } = bootActive();
  scope._feed([A('x', '2026-12-19T08:00:00.000Z')]);
  scope.sortBy('status');
  sent.length = 0;
  scope.ack(scope.rows[0]);
  assert.deepStrictEqual(sent, [{ payload: { action: 'ACK', instanceId: 'x' } }]);
});

// ===================================================================
// Alarm History
// ===================================================================

test('Alarm History: default is most-recently-cleared on top', () => {
  const { scope } = bootHistory();
  // This reproduces what the backend already handed the table
  // (history.slice(-400).reverse()), so the default view is unchanged.
  assert.strictEqual(scope.sortKey, 'clearedTs');
  assert.strictEqual(scope.sortDesc, true);

  scope._feed([
    H('b', '2026-12-19T09:00:00.000Z'),
    H('c', '2026-12-17T09:00:00.000Z'),
    H('a', '2026-12-20T09:00:00.000Z'),
  ]);
  assert.deepStrictEqual(scope._ids(), ['a', 'b', 'c']);
});

test('Alarm History: an old alarm cleared a minute ago is the newest entry', () => {
  const { scope } = bootHistory();
  scope._feed([
    { ...H('justcleared', '2026-12-20T12:00:00.000Z'), raisedTs: '2026-12-17T01:00:00.000Z' },
    { ...H('yesterday', '2026-12-19T12:00:00.000Z'), raisedTs: '2026-12-19T11:00:00.000Z' },
  ]);
  assert.deepStrictEqual(
    scope._ids(),
    ['justcleared', 'yesterday'],
    'cleared time, not raised time, is what "latest" means in a cleared-alarm log',
  );

  // ...and Raised is one tap away, which reverses them.
  scope.sortBy('raisedTs');
  assert.deepStrictEqual(scope._ids(), ['yesterday', 'justcleared']);
});

test('Alarm History: the WHOLE list is sorted, then paged', () => {
  const { scope } = bootHistory();
  // 25 entries cleared oldest-first, so the newest is the LAST one fed.
  const rows = [];
  for (let i = 0; i < 25; i += 1) {
    rows.push(H(`r${i}`, `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`));
  }
  scope._feed(rows);

  assert.strictEqual(scope.pageSize, 10);
  assert.strictEqual(scope.pages(), 3);
  assert.deepStrictEqual(
    scope._pageIds(),
    ['r24', 'r23', 'r22', 'r21', 'r20', 'r19', 'r18', 'r17', 'r16', 'r15'],
    'page 1 must hold the ten newest of ALL 25, not the first ten as sent',
  );

  // Sorting ascending must bring the oldest to page 1 - which only happens
  // if the sort ran over the whole list and not over the visible page.
  scope.sortBy('clearedTs');
  assert.strictEqual(scope.sortDesc, false);
  assert.deepStrictEqual(scope._pageIds()[0], 'r0');
});

test('Alarm History: sorting returns to page 1', () => {
  const { scope } = bootHistory();
  const rows = [];
  for (let i = 0; i < 25; i += 1) {
    rows.push(H(`r${i}`, `2026-12-01T00:${String(i).padStart(2, '0')}:00.000Z`));
  }
  scope._feed(rows);
  scope.next();
  scope.next();
  assert.strictEqual(scope.page, 3);

  scope.sortBy('level');
  assert.strictEqual(scope.page, 1, 'page 5 of a reordered list is nobody\'s destination');
});

test('Alarm History: Level sorts by severity, not alphabetically', () => {
  const { scope } = bootHistory();
  const t = '2026-12-19T08:00:00.000Z';
  scope._feed([
    H('watch', t, { level: 'WATCH' }),
    H('crit', t, { level: 'CRITICAL' }),
    H('warn', t, { level: 'WARNING' }),
  ]);
  scope.sortBy('level');
  assert.deepStrictEqual(scope._ids(), ['crit', 'warn', 'watch']);
});

test('Alarm History: a never-acknowledged alarm sinks to the bottom', () => {
  const { scope } = bootHistory();
  scope._feed([
    H('never', '2026-12-19T09:00:00.000Z'),
    H('acked', '2026-12-19T08:00:00.000Z', { ackTs: '2026-12-19T07:30:00.000Z' }),
  ]);
  scope.sortBy('ackTs');
  assert.strictEqual(scope.sortDesc, true);
  assert.deepStrictEqual(
    scope._ids(),
    ['acked', 'never'],
    'an absent ackTs belongs at the bottom of a descending sort, not the top',
  );
});

test('Alarm History: ties break newest-cleared-first', () => {
  const { scope } = bootHistory();
  scope._feed([
    H('z_old', '2026-12-17T09:00:00.000Z', { zone_name: 'Z1' }),
    H('z_new', '2026-12-20T09:00:00.000Z', { zone_name: 'Z1' }),
  ]);
  scope.sortBy('zone'); // identical zone: pure tie-break
  assert.deepStrictEqual(scope._ids(), ['z_new', 'z_old']);
});

test('Alarm History: a refresh re-sorts but never clobbers the chosen column', () => {
  const { scope } = bootHistory();
  scope._feed([H('a', '2026-12-19T08:00:00.000Z')]);
  scope.sortBy('joint'); // ascending by name

  scope._feed([
    H('n2', '2026-12-20T09:00:00.000Z', { joint_name: 'Riser bend' }),
    H('n1', '2026-12-19T08:00:00.000Z', { joint_name: 'Above ACB-8' }),
  ]);
  assert.strictEqual(scope.sortKey, 'joint');
  assert.strictEqual(scope.sortDesc, false);
  assert.deepStrictEqual(scope._ids(), ['n1', 'n2'], 'the refresh reset the sort');
});

test('Alarm History: the CSV export follows the table order', () => {
  const { scope } = bootHistory();
  scope._feed([
    H('b', '2026-12-19T09:00:00.000Z', { joint_id: 'JB' }),
    H('a', '2026-12-20T09:00:00.000Z', { joint_id: 'JA' }),
  ]);

  scope.exportCSV();
  let rows = scope._saved.pop().trim().split('\n').slice(1);
  assert.match(rows[0], /"JA"/, 'default order: newest cleared first');

  scope.sortBy('clearedTs'); // flip to oldest-first
  scope.exportCSV();
  rows = scope._saved.pop().trim().split('\n').slice(1);
  assert.match(
    rows[0], /"JB"/,
    'a file ordered differently from the table it came from is a bug report',
  );
});

test('Alarm History: the paged rows read the sorted array', () => {
  const fmt = template(HISTORY);
  assert.match(fmt, /return scope\.sorted\.slice\(start, start\+scope\.pageSize\)/);
  assert.ok(
    !/return scope\.history\.slice\(start/.test(fmt),
    'paging off `history` again would silently restore the unsorted order',
  );
});

test('Alarm History: only the sortable headers carry the pointer affordance', () => {
  const fmt = template(HISTORY);
  for (const k of ['raisedTs', 'joint', 'zone', 'level', 'ackTs', 'clearedTs', 'description']) {
    assert.ok(fmt.includes(`ng-click="sortBy('${k}')"`), `${k} header is not clickable`);
    assert.ok(fmt.includes(`{{arrow('${k}')}}`), `${k} header shows no direction`);
  }
  // '#' is page-offset and 'Status' reads CLEARED on every row: both plain.
  assert.ok(fmt.includes('<th>#</th>'), "'#' should not have become sortable");
  assert.ok(fmt.includes('<th>Status</th>'), "'Status' should not have become sortable");
  assert.match(fmt, /th\.sortable \{\s*cursor: pointer;/);
  assert.ok(
    !/th \{[^}]*cursor: pointer/.test(fmt),
    'the blanket th cursor is back - every header promises a click again',
  );
});

test('Alarm History: the optional Ack/Cleared headers stay optional', () => {
  const fmt = template(HISTORY);
  // Making them sortable must not have cost them their ng-if, or hiding a
  // column would leave its heading behind with no cells under it.
  assert.match(fmt, /<th ng-if="cols\.ack" class="sortable"/);
  assert.match(fmt, /<th ng-if="cols\.cleared" class="sortable"/);
});

// ===================================================================
// The two copies
// ===================================================================

test('both templates agree on the severity ranking', () => {
  // A ui_template cannot require() a module, so the comparator is
  // necessarily duplicated. This is the one constant whose drift would be
  // silent and wrong: the tables would disagree about which alarm is worse.
  const rank = (id) => {
    const m = template(id).match(/var LEVEL_RANK = \{([^}]*)\};/);
    assert.ok(m, `no LEVEL_RANK in ${id}`);
    return m[1].replace(/\s+/g, '');
  };
  assert.strictEqual(rank(ACTIVE), rank(HISTORY));
  assert.strictEqual(rank(ACTIVE), 'CRITICAL:3,WARNING:2,WATCH:1');
});
