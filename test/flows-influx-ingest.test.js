'use strict';

/**
 * The legacy "Busbar" InfluxDB ingest, and the relay that feeds its RoR / dT.
 *
 * This is a SECOND Influx writer, separate from src/historian/influx-points.js
 * (measurement `bt_kpi`). It is the one the panel's Grafana dashboard actually
 * reads, and it had two defects that together produced three days of flat-zero
 * RoR and dT trends while the alarm path reported RoR 47.39:
 *
 *   1. The relay did `msg.payload.deltaT.ema` with no guard. ProcessLogic sets
 *      `deltaT = null` when no usable ambient resolves, so once AMBIENT_101 was
 *      blacklisted it threw on EVERY joint message - and `ror` is written on
 *      the line AFTER the throw, so BOTH globals stopped updating.
 *   2. `validateValue()` turned undefined AND null into 0 and wrote it as a
 *      real measurement.
 *
 * These run the node source straight out of flows_BBT.json, so they pin the
 * deployed artifact rather than a copy of it.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const FLOWS = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'flows', 'flows_BBT.json'), 'utf8'));
const RELAY = 'fc5e513372ff7453';
const INGEST = '2978fd45db77d953';
const src = (id) => {
  const n = FLOWS.find((x) => x.id === id);
  assert.ok(n, `node ${id} must exist in flows_BBT.json`);
  return n.func;
};

/**
 * A Node-RED-shaped context. It must resolve BRACKET PATHS - `sensorData[20][0]`,
 * `sensorRorCh[20][3]` - because both nodes address context that way and a flat
 * string-key fake would make them silently read undefined and pass for the wrong
 * reason. (It did, on the first run of these tests.)
 */
function harness() {
  const store = {};
  const path = (k) => k.match(/^(\w+)\[([^\]]+)\](?:\[([^\]]+)\])?$/);
  const ctx = {
    set: (k, v) => {
      const m = path(k);
      if (!m) { store[k] = v; return; }
      const [, root, a, b] = m;
      const r = (store[root] = store[root] || {});
      if (b === undefined) { r[a] = v; return; }
      const lvl = (r[a] = (typeof r[a] === 'object' && r[a] !== null) ? r[a] : {});
      lvl[b] = v;
    },
    get: (k) => {
      const m = path(k);
      if (!m) return store[k];
      const [, root, a, b] = m;
      const r = store[root];
      if (!r) return undefined;
      return b === undefined ? r[a] : (r[a] && typeof r[a] === 'object' ? r[a][b] : undefined);
    },
  };
  const node = { warn() {}, status() {} };
  return {
    store, ctx,
    relay: (payload) => new Function('msg', 'global', 'node', src(RELAY))({ payload }, ctx, node),
    ingest: () => new Function('global', 'node', src(INGEST))(ctx, node),
  };
}

/** One commissioned joint, J14 on slave 14 register 3. */
function commission(h) {
  h.store.slaveLength = 1;
  h.store.sID0 = 14;
  h.store.sregisterAddress0 = 3;
  h.store.joint_master_zone_A = [{ slaveID: 14, joint_id: 'J14', zone_name: 'Zone1', zone_id: 'z1' }];
  return h;
}
const points = (h) => (h.ingest() || [[]])[0];

describe('the RoR/dT relay survives a dead ambient (2026-12-21)', () => {
  test('does not throw when ProcessLogic reports deltaT: null', () => {
    // The crash. AMBIENT_101 blacklisted 18/12 15:00 -> deltaT null on every
    // joint message -> TypeError -> neither global written for three days.
    const h = harness();
    assert.doesNotThrow(() => h.relay({ joint_id: 'J14', slaveID: 14, ror: 47.39, deltaT: null }));
  });

  test('and STILL records RoR, which does not depend on the ambient', () => {
    // The sharp edge: `ror` was read on the line above the throw and written on
    // the line below it, so a dead ambient silently took RoR down with it.
    const h = harness();
    h.relay({ joint_id: 'J14', slaveID: 14, ror: 47.39, deltaT: null });
    assert.equal(h.ctx.get('sensorRorCh[14][1]'), 47.39);
  });

  test('writes dT as NULL rather than leaving a stale value in place', () => {
    // An untouched key keeps serving the last dT from before the ambient died.
    // A stale number that looks live is worse than no number.
    const h = harness();
    h.relay({ joint_id: 'J14', slaveID: 14, ror: 1.2, deltaT: { raw: 9.9, ema: 9.8 } });
    assert.equal(h.ctx.get('sensordTCh[14][1]'), 9.8);
    h.relay({ joint_id: 'J14', slaveID: 14, ror: 1.3, deltaT: null });
    assert.equal(h.ctx.get('sensordTCh[14][1]'), null, 'must be cleared, not left at 9.8');
  });

  test('a healthy message is unchanged', () => {
    const h = harness();
    h.relay({ joint_id: 'J14', slaveID: 14, ror: 1.25, deltaT: { raw: 4.1, ema: 3.9 } });
    assert.equal(h.ctx.get('sensorRorCh[14][1]'), 1.25);
    assert.equal(h.ctx.get('sensordTCh[14][1]'), 3.9);
  });

  test('a message with no joint_id is ignored', () => {
    const h = harness();
    assert.doesNotThrow(() => h.relay({ slaveID: 14, ror: 1 }));
    assert.equal(h.ctx.get('sensorRorCh[14][1]'), undefined);
  });
});

describe('the ingest never fabricates a zero (2026-12-21)', () => {
  test('no temperature -> NO point at all, so the trend shows a gap', () => {
    // validateValue(undefined) wrote 0 and InfluxDB stored it as a real
    // measurement, indistinguishable from a genuine reading.
    const h = commission(harness());
    assert.deepEqual(points(h), [], 'a missing reading must not become 0 C');
  });

  test('null is rejected too - isNaN(null) is false, which is how it got through', () => {
    const h = commission(harness());
    h.ctx.set('sensorData[14][3]', null);
    assert.deepEqual(points(h), []);
  });

  test('temperature present but RoR/dT absent -> the point keeps the temperature', () => {
    // Dropping the whole point would lose a real reading just because the
    // ambient is down. The panel is in exactly this state.
    const h = commission(harness());
    h.ctx.set('sensorData[14][3]', 28.4);
    const [fields, tags] = points(h)[0].payload;
    assert.deepEqual(fields, { value: 28.4 }, 'RoR and dT omitted, not zeroed');
    assert.deepEqual(tags, { type: 'J14', zone: 'Zone1', zone_id: 'z1' });
  });

  test('a dead ambient costs dT only, never RoR', () => {
    // End to end: the state this panel has been in since 18/12.
    const h = commission(harness());
    h.relay({ joint_id: 'J14', slaveID: 14, ror: 47.39, deltaT: null });
    h.ctx.set('sensorData[14][3]', 28.4);
    assert.deepEqual(points(h)[0].payload[0], { value: 28.4, RoR: 47.39 });
  });

  test('everything healthy -> all three fields', () => {
    const h = commission(harness());
    h.relay({ joint_id: 'J14', slaveID: 14, ror: 1.25, deltaT: { raw: 4.1, ema: 3.9 } });
    h.ctx.set('sensorData[14][3]', 31.2);
    assert.deepEqual(points(h)[0].payload[0], { value: 31.2, RoR: 1.25, dT: 3.9 });
  });

  test('a GENUINE 0.0 C reading is still recorded', () => {
    // Absent is not zero, but zero is not absent either. Whether a device that
    // actively answers 0.0 C should be believed is the separate zero-sentinel
    // question (ambient-resolver.js has one, the joint path does not) and this
    // change deliberately does not decide it.
    const h = commission(harness());
    h.ctx.set('sensorData[14][3]', 0);
    assert.equal(points(h)[0].payload[0].value, 0);
  });

  test('the fabricating helper is gone from the code', () => {
    const code = src(INGEST).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    assert.ok(!/validateValue/.test(code),
      'validateValue turned undefined AND null into 0 - it must not come back');
  });
});

describe('a multi-channel module is keyed by (unit, channel) (2026-12-21)', () => {
  /*
   * `jointMap[j.slaveID] = j` OVERWRITES. A 4-channel module carrying four
   * joints collapsed to one map entry, so all four legacy rows were attributed
   * to whichever joint was last - four different temperatures charted under one
   * joint_id, three joints absent, and one shared RoR because `sensorRor[]` was
   * keyed by slaveID too.
   */
  function fourChannelUnit() {
    const h = harness();
    h.store.slaveLength = 4;
    [0, 1, 2, 3].forEach((k) => { h.store['sID' + k] = 20; h.store['sregisterAddress' + k] = k * 2; });
    h.store.joint_master_zone_A = [1, 2, 3, 4].map((ch) => ({
      slaveID: 20, channel: ch, joint_id: 'J' + (13 + ch), zone_name: 'Zone1', zone_id: 'z1',
    }));
    return h;
  }
  const feed = (h, ch, addr, temp, ror) => {
    h.ctx.set('sensorData[20][' + addr + ']', temp);
    h.relay({ joint_id: 'J' + (13 + ch), slaveID: 20, channel: ch, ror, deltaT: { raw: 9, ema: 8.5 } });
  };

  test('every channel reaches its OWN joint, with its OWN RoR', () => {
    const h = fourChannelUnit();
    [[1, 0, 28.1, 47.39], [2, 2, 29.4, 46.96], [3, 4, 30.2, 47.27], [4, 6, 31.8, 47.73]]
      .forEach(([ch, addr, t, r]) => feed(h, ch, addr, t, r));
    const pts = points(h);
    assert.equal(pts.length, 4);
    assert.deepEqual(pts.map((p) => p.payload[1].type), ['J14', 'J15', 'J16', 'J17']);
    assert.deepEqual(pts.map((p) => p.payload[0].value), [28.1, 29.4, 30.2, 31.8]);
    assert.deepEqual(pts.map((p) => p.payload[0].RoR), [47.39, 46.96, 47.27, 47.73],
      'one shared RoR across the unit was the bug');
  });

  test('the relay keeps the channels apart instead of overwriting', () => {
    const h = harness();
    h.relay({ joint_id: 'J14', slaveID: 20, channel: 1, ror: 1.1, deltaT: { raw: 2, ema: 2 } });
    h.relay({ joint_id: 'J17', slaveID: 20, channel: 4, ror: 9.9, deltaT: { raw: 3, ema: 3 } });
    assert.equal(h.ctx.get('sensorRorCh[20][1]'), 1.1);
    assert.equal(h.ctx.get('sensorRorCh[20][4]'), 9.9, 'channel 4 must not clobber channel 1');
  });

  test('a commissioned channel with NO joint does not shift the ones after it', () => {
    // The channel number comes from counting rows per unit, so a row that is
    // skipped must still consume its number - otherwise channel 3 silently
    // becomes channel 2 and charts under the wrong joint.
    const h = fourChannelUnit();
    h.store.joint_master_zone_A = [
      { slaveID: 20, channel: 1, joint_id: 'J14', zone_name: 'Zone1', zone_id: 'z1' },
      { slaveID: 20, channel: 4, joint_id: 'J17', zone_name: 'Zone1', zone_id: 'z1' },
    ];
    [[1, 0, 28.1, 1.1], [2, 2, 29.4, 2.2], [3, 4, 30.2, 3.3], [4, 6, 31.8, 4.4]]
      .forEach(([ch, addr, t, r]) => feed(h, ch, addr, t, r));
    const pts = points(h);
    assert.deepEqual(pts.map((p) => p.payload[1].type), ['J14', 'J17']);
    assert.equal(pts[1].payload[0].value, 31.8, 'J17 must get channel 4, not channel 2');
    assert.equal(pts[1].payload[0].RoR, 4.4);
  });

  test('a single-channel panel behaves exactly as before', () => {
    // The overwhelming majority of commissioned units. This must not regress.
    const h = commission(harness());
    h.relay({ joint_id: 'J14', slaveID: 14, channel: 1, ror: 1.25, deltaT: { raw: 4.1, ema: 3.9 } });
    h.ctx.set('sensorData[14][3]', 31.2);
    assert.deepEqual(points(h)[0].payload[0], { value: 31.2, RoR: 1.25, dT: 3.9 });
  });

  test('a draft row written before the Ch column is read as channel 1', () => {
    // `buildLegacyDrafts` writes `channel` now, but a panel commissioned before
    // the column existed has rows without it. Defaulting to 1 keeps every
    // single-channel panel working untouched.
    const h = harness();
    h.store.slaveLength = 1;
    h.store.sID0 = 14; h.store.sregisterAddress0 = 3;
    h.store.joint_master_zone_A = [{ slaveID: 14, joint_id: 'J14', zone_name: 'Zone1', zone_id: 'z1' }];
    h.relay({ joint_id: 'J14', slaveID: 14, ror: 2.5, deltaT: null });   // no channel either
    h.ctx.set('sensorData[14][3]', 27.0);
    assert.deepEqual(points(h)[0].payload[0], { value: 27.0, RoR: 2.5 });
  });

  test('the slaveID-only keys are gone from the code', () => {
    const code = (id) => src(id).split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    for (const id of [RELAY, INGEST]) {
      assert.ok(!/sensorRor\[/.test(code(id)) && !/sensordT\[/.test(code(id)),
        'the old per-slave globals must not come back');
    }
    assert.ok(!/jointMap\[sID\]/.test(code(INGEST)), 'the overwriting lookup must not come back');
  });
});

describe('the unused Historian tab stays disabled (2026-12-21)', () => {
  test('both the flow tab and its dashboard tab are disabled', () => {
    // User: not using it. It is self-contained - its only inbound wiring is the
    // two KPI link-outs (which keep serving every other consumer) and it owned
    // the whole "Trends" dashboard tab. Nothing outside it reads bt_kpi.
    for (const [id, what] of [['9c1d2e3f4a5b6c00', 'Historian flow tab'],
                              ['9c1d2e3f4a5b7000', 'Trends dashboard tab']]) {
      const n = FLOWS.find((x) => x.id === id);
      assert.ok(n, `${what} must still exist (disabled, not deleted)`);
      assert.equal(n.disabled, true, `${what} must be disabled`);
    }
  });

  test('the JOINT KPI tap still has live consumers - Cloud Gateway and BMS', () => {
    // The one that matters: disabling a consumer must not strand the producer.
    // (`KPI Stream - Ambient` is now unconsumed and `KPI Stream - Unassigned`
    // always was - see the test below, which states that rather than hiding it.)
    const byId = new Map(FLOWS.map((n) => [n.id, n]));
    const tabOf = (n) => byId.get(n.z);
    const out = FLOWS.find((n) => n.type === 'link out' && n.name === 'KPI Stream - Joint (link out)');
    assert.ok(out, 'the joint KPI tap must exist');
    const live = (out.links || [])
      .map((id) => byId.get(id))
      .filter((n) => n && tabOf(n) && tabOf(n).disabled !== true);
    assert.ok(live.length >= 2,
      `joint KPI must still reach live consumers, got ${live.map((n) => n.name).join(', ')}`);
  });

  test('the AMBIENT KPI tap is now unconsumed, and that is recorded', () => {
    // A true consequence of disabling the Historian: its link-in was the only
    // consumer. Harmless - ambient still reaches Grafana through the legacy
    // sensorData path that the "Busbar" ingest reads, and ProcessLogic computes
    // ΔT from its own ambient state, not from this tap. Pinned so that a future
    // reader finds it stated rather than discovering it.
    const byId = new Map(FLOWS.map((n) => [n.id, n]));
    const out = FLOWS.find((n) => n.type === 'link out' && n.name === 'KPI Stream - Ambient (link out)');
    assert.ok(out, 'the ambient KPI tap must exist');
    const live = (out.links || [])
      .map((id) => byId.get(id))
      .filter((n) => n && byId.get(n.z) && byId.get(n.z).disabled !== true);
    assert.equal(live.length, 0, 'if something starts consuming it, update this note');
  });
});
