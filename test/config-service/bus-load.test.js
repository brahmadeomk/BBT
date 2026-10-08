'use strict';

/**
 * The combined rate across segments — the number R10 and R16 both miss.
 *
 * Both rules loop per bus. R10 asks whether a segment's sweep fits its own poll
 * interval; R16 asks whether a segment is electrically overloaded. Neither asks
 * how many frames per second arrive in TOTAL, which is what sets the load on
 * the single thread that runs every function node.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { computeBusLoad, suggestInterFrameMs } = require('../../src/config-service/bus-load');

const bus = (id, ifm) => ({
  bus_id: id, type: 'rtu', port: `/dev/busduct-${id}`, baud: 9600, parity: 'N',
  stop_bits: 1, timeout_ms: 500, retries: 2, inter_frame_ms: ifm,
});
const sl = (i, b, over = {}) => ({
  slave_id: `sl${String(i).padStart(3, '0')}`, bus_id: b, unit_address: i, model: 'X',
  channels: 1, poll_interval_s: 30,
  registers: { function_code: 3, temp_base_addr: 0, temp_word_count: 1, temp_scale: 0.1 },
  ...over,
});
const doc = (spec) => ({
  modbus: {
    buses: spec.map((s) => bus(s.id, s.ifm)),
    slaves: spec.flatMap((s) => Array.from({ length: s.n }, (_, k) => sl(s.base + k, s.id, s.over || {}))),
  },
  joints: [],
});

describe('combined load across segments', () => {
  test('one bus: the combined rate is that bus', () => {
    const r = computeBusLoad(doc([{ id: 'bus1', ifm: 250, n: 88, base: 1 }]));
    assert.equal(r.buses.length, 1);
    assert.equal(r.combined.frames_per_sec, r.buses[0].frames_per_sec);
  });

  test('SPLITTING a panel across two segments does NOT reduce the panel rate', () => {
    // The decision log predicted exactly this: "two segments at 3.7 frames/s
    // each is 7.4 frames/s of work". Splitting halves the SWEEP TIME, which is
    // R10 headroom; it does not halve CPU.
    const one = computeBusLoad(doc([{ id: 'bus1', ifm: 250, n: 88, base: 1 }]));
    const two = computeBusLoad(doc([
      { id: 'bus1', ifm: 250, n: 44, base: 1 },
      { id: 'bus2', ifm: 250, n: 44, base: 100 },
    ]));
    assert.ok(two.combined.frames_per_sec > one.combined.frames_per_sec * 1.8,
      `split should roughly double the panel rate, got ${one.combined.frames_per_sec} -> ${two.combined.frames_per_sec}`);
    assert.ok(two.buses[0].r10_headroom_pct > one.buses[0].r10_headroom_pct,
      'while each segment gains R10 headroom - which is the trap');
  });

  test('THE TRAP: a faster bus shows MORE R10 headroom while costing more CPU', () => {
    // A segment at a low inter_frame_ms sweeps quicker, so every per-bus rule
    // reports it as healthier. It is the expensive one.
    const r = computeBusLoad(doc([
      { id: 'bus1', ifm: 250, n: 44, base: 1 },
      { id: 'bus2', ifm: 20, n: 44, base: 100 },
    ]));
    const [slow, fast] = r.buses;
    assert.ok(fast.r10_headroom_pct > slow.r10_headroom_pct, 'the fast bus looks healthier');
    assert.ok(fast.frames_per_sec > slow.frames_per_sec * 3, 'while generating far more work');
    assert.equal(fast.r10_fits && slow.r10_fits, true, 'and BOTH pass R10, so nothing warns');
  });

  test('switched-off devices are not polled, so they cost no frames', () => {
    // Deliberately different from R16, which counts them: electrical load is
    // about what is wired on, frame rate about what is actually read.
    const d = doc([{ id: 'bus1', ifm: 250, n: 10, base: 1, over: { enabled: false } }]);
    assert.equal(computeBusLoad(d).combined.slaves, 0);
    assert.equal(computeBusLoad(d, { countDisabled: true }).combined.slaves, 10);
  });

  test('R10 failure is reported, not hidden', () => {
    const d = doc([{ id: 'bus1', ifm: 250, n: 200, base: 1 }]);
    const b = computeBusLoad(d).buses[0];
    assert.equal(b.r10_fits, false);
    assert.ok(b.sweep_ms > b.min_poll_ms);
  });

  test('a bus with no slaves does not divide by zero', () => {
    const r = computeBusLoad({ modbus: { buses: [bus('bus1', 250)], slaves: [] }, joints: [] });
    assert.equal(r.buses[0].frames_per_sec, 0);
    assert.equal(r.buses[0].min_poll_ms, null);
  });

  test('a malformed document reports nothing rather than throwing', () => {
    assert.deepEqual(computeBusLoad(null).buses, []);
    assert.equal(computeBusLoad({}).combined.frames_per_sec, 0);
  });
});

describe('inter_frame_ms suggestions', () => {
  const two = doc([
    { id: 'bus1', ifm: 250, n: 44, base: 1 },
    { id: 'bus2', ifm: 20, n: 44, base: 100 },
  ]);

  test('lands both segments on the same per-device rate', () => {
    // Solving each bus in isolation is what produced the problem; an equal
    // split is what stops a short segment running hot just because it fits.
    const s = suggestInterFrameMs(two, 4);
    assert.equal(s.length, 2);
    assert.equal(s[0].frames_per_sec_target, s[1].frames_per_sec_target,
      'equal device counts should get equal shares');
  });

  test('the suggestion actually hits the target when applied', () => {
    // A suggestion that does not produce the requested rate is worse than none.
    const s = suggestInterFrameMs(two, 4);
    const applied = doc([
      { id: 'bus1', ifm: s[0].inter_frame_ms_suggested, n: 44, base: 1 },
      { id: 'bus2', ifm: s[1].inter_frame_ms_suggested, n: 44, base: 100 },
    ]);
    const got = computeBusLoad(applied).combined.frames_per_sec;
    assert.ok(Math.abs(got - 4) < 0.3, `expected ~4 frames/s, got ${got}`);
  });

  test('it slows the FAST bus down most - that is where the cost is', () => {
    const s = suggestInterFrameMs(two, 4);
    const bus2 = s.find((x) => x.bus_id === 'bus2');
    assert.ok(bus2.inter_frame_ms_suggested > bus2.inter_frame_ms_now * 5);
  });

  test('a zero or absent target yields no advice rather than nonsense', () => {
    assert.deepEqual(suggestInterFrameMs(two, 0), []);
    assert.deepEqual(suggestInterFrameMs(two, undefined), []);
  });
});
