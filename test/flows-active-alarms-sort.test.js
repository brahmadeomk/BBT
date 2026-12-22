'use strict';

// The Active Alarms table's ordering is plain JS inside a ui_template, so it
// is runnable - and worth running. Two of its decisions have real failure
// modes that reading the source does not catch: Level must sort by SEVERITY
// (a string sort reads right only by accident - A-Z gives CRITICAL, WARNING,
// WATCH, which is severity descending), and a tie on any column must break
// newest-first, or grouping by level or zone buries that group's most recent
// alarm at the bottom of it.
//
// This loads the script straight out of flows_BBT.json, so it pins the
// deployable artifact rather than a copy.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const FLOWS = path.join(__dirname, '..', 'flows', 'flows_BBT.json');
const NODE_ID = '24acd52109175c6b'; // Active Alarms UI

function template() {
  const flows = JSON.parse(fs.readFileSync(FLOWS, 'utf8'));
  const n = flows.find((x) => x.id === NODE_ID);
  assert.ok(n, 'Active Alarms UI node is missing from the flow');
  return n.format;
}

/** Run the template's <script> body against a stub Angular scope. */
function boot() {
  const fmt = template();
  const m = fmt.match(/<script>\s*\(function\(scope\)\{([\s\S]*?)\}\)\(scope\);\s*<\/script>/);
  assert.ok(m, 'could not locate the template IIFE');

  const sent = [];
  const scope = {
    send: (msg) => sent.push(msg),
    $watch: (expr, fn) => {
      if (expr === 'msg') scope._onMsg = fn;
    },
    $on: (ev, fn) => {
      if (ev === '$destroy') scope._onDestroy = fn;
    },
  };

  // The template registers a 10s heartbeat; a real timer would hold Node's
  // event loop open forever, so the timers are stubbed out.
  const noop = () => 0;
  // eslint-disable-next-line no-new-func
  new Function('scope', 'setInterval', 'clearInterval', m[1])(scope, noop, noop);

  scope._feed = (payload) => scope._onMsg({ payload });
  scope._ids = () => scope.rows.map((a) => a.instanceId);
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

test('default ordering is newest alarm on top', () => {
  const { scope } = boot();
  assert.strictEqual(scope.sortKey, 'raisedTs');
  assert.strictEqual(scope.sortDesc, true, 'descending, or the oldest sits on top');

  scope._feed([
    A('old', '2026-12-18T10:20:49.000Z'),
    A('new', '2026-12-19T08:39:56.000Z'),
    A('mid', '2026-12-19T08:00:00.000Z'),
  ]);

  assert.deepStrictEqual(scope._ids(), ['new', 'mid', 'old']);
});

test('the ng-repeat reads the sorted view, not the raw array', () => {
  const fmt = template();
  assert.match(fmt, /ng-repeat="a in rows track by a\.instanceId"/);
  assert.ok(
    !/ng-repeat="a in alarms/.test(fmt),
    'repeating over `alarms` again would silently restore the unsorted order',
  );
});

test('Level sorts by severity, not alphabetically', () => {
  const { scope } = boot();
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

test('ties break newest-first on every column', () => {
  const { scope } = boot();
  scope._feed([
    A('crit_old', '2026-12-18T01:00:00.000Z', { level: 'CRITICAL', zone_name: 'Z1' }),
    A('crit_new', '2026-12-19T09:00:00.000Z', { level: 'CRITICAL', zone_name: 'Z1' }),
    A('watch_x', '2026-12-19T10:00:00.000Z', { level: 'WATCH', zone_name: 'Z1' }),
  ]);

  scope.sortBy('level');
  assert.deepStrictEqual(
    scope._ids(),
    ['crit_new', 'crit_old', 'watch_x'],
    "the newest CRITICAL must lead its group, not trail it",
  );

  scope.sortBy('zone'); // every row shares a zone: pure tie-break
  assert.deepStrictEqual(scope._ids(), ['watch_x', 'crit_new', 'crit_old']);
});

test('text columns open A-Z and toggle', () => {
  const { scope } = boot();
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

test('Location falls back to the joint id when unnamed', () => {
  const { scope } = boot();
  const t = '2026-12-19T08:00:00.000Z';
  scope._feed([A('z', t, { joint_id: 'J09' }), A('y', t, { joint_id: 'J02' })]);
  scope.sortBy('location');
  assert.deepStrictEqual(scope._ids(), ['y', 'z']);
});

test('a refresh re-sorts but never clobbers the chosen column', () => {
  const { scope } = boot();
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

test('a missing or unparseable raisedTs cannot throw or reorder the rest', () => {
  const { scope } = boot();
  scope._feed([
    A('good', '2026-12-19T08:00:00.000Z'),
    A('nots', undefined),
    A('junk', 'not-a-date'),
  ]);
  assert.strictEqual(scope.rows.length, 3);
  assert.strictEqual(scope._ids()[0], 'good', 'a real timestamp outranks an absent one');
});

test('only the sortable headers carry the pointer affordance', () => {
  const fmt = template();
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

test('the ACK button still reaches the backend from a sorted row', () => {
  const { scope, sent } = boot();
  scope._feed([A('x', '2026-12-19T08:00:00.000Z')]);
  scope.sortBy('status');
  sent.length = 0;
  scope.ack(scope.rows[0]);
  assert.deepStrictEqual(sent, [{ payload: { action: 'ACK', instanceId: 'x' } }]);
});
