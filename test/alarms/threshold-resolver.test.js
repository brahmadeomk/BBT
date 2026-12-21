'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { resolveThresholds, buildRuntimeProfiles } = require('../../src/alarms/threshold-resolver');

const dt = (w, wa, c) => ({ watch: w, warning: wa, critical: c });
const ror = (w, wa, c) => ({ watch: w, warning: wa, critical: c, timeWindowMin: 20 });
const per = (m) => ({ watchMin: m, warningMin: m, criticalMin: m });

const complete = (n) => ({ deltaT: dt(n, n + 5, n + 10), ror: ror(n, n + 5, n + 10), persistence: per(n) });

/** The shape the global carried before profiles were honoured. */
const FLAT = { ...complete(10) };

/** The shape it carries now: flat default PLUS the profiles map. */
const WITH_PROFILES = {
  ...complete(10),
  profiles: { default: complete(10), outdoor: complete(30), critical_riser: complete(5) },
};

test('threshold resolution', async (t) => {
  await t.test('a joint using a named profile gets that profile', () => {
    const r = resolveThresholds(WITH_PROFILES, 'outdoor');
    assert.equal(r.profile, 'outdoor');
    assert.equal(r.via, 'profile');
    assert.equal(r.deltaT.watch, 30);
    assert.equal(r.persistence.watchMin, 30);
  });

  await t.test('two joints on different profiles get different thresholds', () => {
    const a = resolveThresholds(WITH_PROFILES, 'outdoor');
    const b = resolveThresholds(WITH_PROFILES, 'critical_riser');
    assert.notDeepEqual(a.deltaT, b.deltaT);
    assert.equal(a.deltaT.watch, 30);
    assert.equal(b.deltaT.watch, 5);
  });

  await t.test('no profile named falls to default, and is not flagged as a fallback', () => {
    for (const name of [undefined, null, '', '   ', 'default']) {
      const r = resolveThresholds(WITH_PROFILES, name);
      assert.equal(r.profile, 'default');
      assert.equal(r.via, 'default', `via for ${JSON.stringify(name)}`);
    }
  });

  await t.test('a profile that no longer exists falls back to default rather than going unwatched', () => {
    const r = resolveThresholds(WITH_PROFILES, 'deleted_profile');
    assert.equal(r.profile, 'default');
    assert.equal(r.via, 'fallback_default', 'the fallback must be visible, not silent');
    assert.equal(r.deltaT.watch, 10);
  });

  await t.test('a malformed profile is rejected whole, never half-applied', () => {
    // deltaT present, ror missing: the schema makes all three required, so this
    // is a broken document, not a request to inherit ror from default.
    const cfg = { ...FLAT, profiles: { default: complete(10), broken: { deltaT: dt(1, 2, 3) } } };
    const r = resolveThresholds(cfg, 'broken');
    assert.equal(r.profile, 'default');
    assert.equal(r.deltaT.watch, 10, 'must not take the broken profile deltaT');
    assert.ok(r.ror && r.persistence);
  });
});

test('backward compatibility with the pre-profiles global', async (t) => {
  await t.test('the flat legacy shape still resolves', () => {
    const r = resolveThresholds(FLAT, 'outdoor');
    assert.equal(r.profile, 'default');
    assert.equal(r.via, 'fallback_flat');
    assert.equal(r.deltaT.watch, 10);
  });

  await t.test('flat shape with no profile named reports itself plainly', () => {
    assert.equal(resolveThresholds(FLAT, null).via, 'flat');
  });

  await t.test('an empty profiles map does not shadow the flat shape', () => {
    const r = resolveThresholds({ ...FLAT, profiles: {} }, 'outdoor');
    assert.equal(r.deltaT.watch, 10, 'must fall through to flat, not return null');
  });
});

test('fail-safe: never silently stops alarming', async (t) => {
  await t.test('null only when there are no usable thresholds anywhere', () => {
    assert.equal(resolveThresholds(null, 'x'), null);
    assert.equal(resolveThresholds(undefined, 'x'), null);
    assert.equal(resolveThresholds({}, 'x'), null);
    assert.equal(resolveThresholds({ deltaT: dt(1, 2, 3) }, 'x'), null, 'partial flat is not usable');
  });

  await t.test('a broken default still resolves through the flat shape', () => {
    const r = resolveThresholds({ ...FLAT, profiles: { default: { deltaT: dt(1, 2, 3) } } }, 'default');
    assert.ok(r, 'must not go unwatched because the default profile is malformed');
    assert.equal(r.deltaT.watch, 10);
  });

  await t.test('returns only the three groups, never profile metadata', () => {
    const cfg = { profiles: { default: { ...complete(10), clear_hysteresis_pct: 20, description: 'x' } } };
    const r = resolveThresholds(cfg, 'default');
    assert.deepEqual(Object.keys(r).sort(), ['deltaT', 'persistence', 'profile', 'ror', 'via']);
  });
});

test('buildRuntimeProfiles', async (t) => {
  await t.test('carries every complete profile, stripped to the three groups', () => {
    const out = buildRuntimeProfiles({
      profiles: { default: { ...complete(10), description: 'd' }, outdoor: complete(30) },
    });
    assert.deepEqual(Object.keys(out).sort(), ['default', 'outdoor']);
    assert.deepEqual(Object.keys(out.default).sort(), ['deltaT', 'persistence', 'ror']);
    assert.equal(out.outdoor.deltaT.watch, 30);
  });

  await t.test('drops malformed profiles rather than publishing them', () => {
    const out = buildRuntimeProfiles({ profiles: { default: complete(10), broken: { deltaT: dt(1, 2, 3) } } });
    assert.deepEqual(Object.keys(out), ['default']);
  });

  await t.test('null (not {}) when there is nothing to publish, so callers can spread it away', () => {
    assert.equal(buildRuntimeProfiles(null), null);
    assert.equal(buildRuntimeProfiles({}), null);
    assert.equal(buildRuntimeProfiles({ profiles: {} }), null);
    assert.equal(buildRuntimeProfiles({ profiles: { broken: {} } }), null);
  });
});

test('sensor plausibility limits', async (t) => {
  const { resolveSensorLimits, DEFAULT_SENSOR_MAX_C, DEFAULT_SENSOR_MIN_C } =
    require('../../src/alarms/threshold-resolver');

  await t.test('defaults come from the sensor datasheet, not the old hardcoded 300', () => {
    // NTC element specified -80..+150 degC. 300 was inherited, never derived.
    assert.equal(DEFAULT_SENSOR_MAX_C, 150);
    const r = resolveSensorLimits(undefined);
    assert.equal(r.maxC, 150);
    assert.equal(r.configured, false);
  });

  await t.test('the floor is the application floor, not the sensor capability', () => {
    // -80 is what the element can measure; -40 is what a busduct panel can
    // plausibly be. The band wants the intersection, so -40 binds.
    assert.equal(DEFAULT_SENSOR_MIN_C, -40);
    assert.equal(resolveSensorLimits({ sensor_fault: { sensor_error_above_c: 200 } }).minC, -40);
  });

  await t.test('a configured ceiling inside the schema bounds is honoured', () => {
    const r = resolveSensorLimits({ sensor_fault: { sensor_error_above_c: 200 } });
    assert.equal(r.maxC, 200);
    assert.equal(r.configured, true);
  });

  await t.test('an out-of-range ceiling falls back rather than being obeyed', () => {
    // Read from a mutable global: a corrupt or hand-edited 99999 would silently
    // disable sensor-fault detection on a fire-safety monitor.
    for (const bad of [99999, 0, -1, 99, 501, NaN, Infinity, '200', null, {}]) {
      const r = resolveSensorLimits({ sensor_fault: { sensor_error_above_c: bad } });
      assert.equal(r.maxC, 150, `ceiling ${JSON.stringify(bad)} must not be obeyed`);
      assert.equal(r.configured, false);
    }
  });

  await t.test('the schema bounds are the ones enforced', () => {
    assert.equal(resolveSensorLimits({ sensor_fault: { sensor_error_above_c: 100 } }).maxC, 100);
    assert.equal(resolveSensorLimits({ sensor_fault: { sensor_error_above_c: 500 } }).maxC, 500);
  });

  await t.test('a config with no sensor_fault block still yields a usable band', () => {
    const r = resolveSensorLimits({ deltaT: {}, ror: {}, persistence: {} });
    assert.equal(r.maxC, 150);
    assert.equal(r.minC, -40);
  });
});

// ---------------------------------------------------------------------------
// Traceability on the alarm description (2026-09-19, operator request).
// ---------------------------------------------------------------------------
const { describeProfile } = require('../../src/alarms/threshold-resolver');

test('describeProfile - which threshold set produced this number', async (t) => {
  const tag = (name, cfg = WITH_PROFILES) => describeProfile(resolveThresholds(cfg, name));

  await t.test('a named profile is named', () => {
    assert.strictEqual(tag('outdoor'), ' [outdoor]');
  });

  await t.test('an unset profile, and an explicit default, both read as default', () => {
    // They resolve to the same thresholds and neither is anomalous, so the tag
    // must not invite the operator to tell two spellings of normal apart.
    assert.strictEqual(tag(null), ' [default]');
    assert.strictEqual(tag('default'), ' [default]');
  });

  await t.test('a MISSING profile names what was asked for, not just what was used', () => {
    // The case that earns this feature. A3 rejects a dangling reference at apply
    // time, but cfg/alarms and cfg/joints version independently - a profile can
    // be deleted out from under a joint and the panel keeps watching it on
    // default. Until now that was invisible and read as a wrong threshold.
    assert.strictEqual(tag('zone_1_alarm_profile'), " [default - 'zone_1_alarm_profile' not found]");
  });

  await t.test('the same holds when only the flat legacy shape is available', () => {
    assert.strictEqual(tag('outdoor', FLAT), " [default - 'outdoor' not found]");
    assert.strictEqual(tag(null, FLAT), ' [default]');
  });

  await t.test('nothing resolvable yields an empty suffix, never "undefined"', () => {
    // resolveThresholds returns null when there is nothing usable; the Alarm
    // Manager falls back to the panel-wide set and must still build a
    // description rather than printing the word undefined at an operator.
    for (const bad of [null, undefined, {}, { profile: '' }, 'nonsense']) {
      assert.strictEqual(describeProfile(bad), '');
    }
  });

  await t.test('`requested` is set ONLY on a fallback, so the ordinary case stays clean', () => {
    assert.strictEqual('requested' in resolveThresholds(WITH_PROFILES, 'outdoor'), false);
    assert.strictEqual('requested' in resolveThresholds(WITH_PROFILES, 'default'), false);
    assert.strictEqual('requested' in resolveThresholds(WITH_PROFILES, null), false);
    assert.strictEqual(resolveThresholds(WITH_PROFILES, 'gone').requested, 'gone');
  });

  await t.test('it composes onto a real description with no double spacing', () => {
    assert.strictEqual(`J01: RoR 3.10 >= 2${tag('outdoor')}`, 'J01: RoR 3.10 >= 2 [outdoor]');
  });
});

test('the Alarm Manager actually uses it', async (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const mgr = () => {
    const flows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'flows', 'flows_BBT.json'), 'utf8'));
    return flows.find((n) => n.id === 'de6fcc55794afd9e').func;
  };
  const count = (hay, needle) => hay.split(needle).length - 1;

  await t.test('both threshold-driven descriptions carry the tag', () => {
    const fn = mgr();
    assert.ok(fn.includes('RoR ${d.ror.toFixed(2)} \u2265 ${L.th}`) + _profileTag'.replace('\\u2265', '\u2265')), 'RoR');
    assert.strictEqual(count(fn, '+ _profileTag,'), 2, 'exactly the two threshold-driven raises');
  });

  await t.test('and the profile is carried as a FIELD too, not only inside the string', () => {
    // So the CSV export, the cloud alarm message and any future consumer need
    // not regex a display string - the precedent joint_name set on 2026-08-31.
    assert.strictEqual(count(mgr(), 'threshold_profile: _profileName,'), 2);
  });

  await t.test('sensor-fault and comm alarms are NOT tagged', () => {
    // They are not produced by a threshold set, so naming one would be noise -
    // the same reasoning that leaves panel-scoped alarms unprefixed.
    const fn = mgr();
    const i = fn.indexOf('description: describeJoint(S.description)');
    assert.ok(i > 0, 'the sensor-status raise is still there');
    assert.ok(!fn.slice(i, i + 80).includes('_profileTag'));
  });

  await t.test('a failure to build the label can never stop an alarm', () => {
    const fn = mgr();
    const i = fn.indexOf('_profileTag = ');
    assert.ok(fn.slice(i - 400, i + 400).includes('catch'), 'the resolve is inside a try/catch');
  });
});

test('the zero sentinel, completing the band (2026-12-21)', async (t) => {
  /*
   * The band rejects the IMPLAUSIBLE; the sentinel rejects the FABRICATED. A
   * busduct joint in a live panel is never at 0.0 C - a Modbus register reading
   * exactly zero is what a disconnected or unpowered module returns, fresh and
   * in-band and status-OK, so every other check passes it.
   *
   * ProcessLogic's own band comment already cited the ambient path as having
   * "band + zero sentinel" since 2026-07-28. Only the band half was ever added
   * to the joint path. The missing half is what let a joint pinned at 0 drag its
   * EMA down and, on recovery, drive RoR = 3 x (reading - EMA) past the watch
   * threshold for about a tau - the 2026-12-19 alarm (five joints, one second,
   * RoR ~47 against a threshold of 10).
   */
  const { resolveSensorLimits, DEFAULT_ZERO_EPS } = require('../../src/alarms/threshold-resolver');
  const { DEFAULT_ZERO_EPS: AMBIENT_EPS } = require('../../src/config-service/ambient-resolver');

  await t.test('is ONE constant shared with the ambient path, not a second copy', () => {
    // Two numbers meaning the same thing is how they drift apart.
    assert.strictEqual(DEFAULT_ZERO_EPS, AMBIENT_EPS);
  });

  await t.test('is returned by resolveSensorLimits, beside the band', () => {
    const r = resolveSensorLimits({ sensor_fault: { sensor_error_above_c: 150 } });
    assert.strictEqual(r.zeroEpsC, DEFAULT_ZERO_EPS);
    assert.strictEqual(r.minC, -40);
    assert.strictEqual(r.maxC, 150);
  });

  await t.test('is present even when the alarm config is missing or junk', () => {
    // The band already falls back to datasheet defaults rather than losing the
    // sensor-fault check; the sentinel must not be the one part that vanishes.
    for (const cfg of [undefined, null, {}, { sensor_fault: {} }, { sensor_fault: { sensor_error_above_c: 'x' } }]) {
      assert.strictEqual(resolveSensorLimits(cfg).zeroEpsC, DEFAULT_ZERO_EPS,
        `zeroEpsC must survive cfg ${JSON.stringify(cfg)}`);
    }
  });

  await t.test('the rule it drives: only a near-zero reading is rejected by it', () => {
    // ProcessLogic's status ladder, verbatim.
    const lim = resolveSensorLimits({ sensor_fault: { sensor_error_above_c: 150 } });
    const status = (val, st = 'ok') => {
      if (st === 'err') return 'Communication_Error';
      if (!Number.isFinite(val)) return 'Sensor_Error';
      if (val > lim.maxC || val < lim.minC) return 'Sensor_Error';
      if (lim.zeroEpsC != null && Math.abs(val) <= lim.zeroEpsC) return 'Sensor_Error';
      return 'OK';
    };
    assert.strictEqual(status(0), 'Sensor_Error', 'exact zero is the no-data value');
    assert.strictEqual(status(0.05), 'Sensor_Error', 'the epsilon is inclusive');
    assert.strictEqual(status(-0.05), 'Sensor_Error', 'and symmetric');
    assert.strictEqual(status(0.06), 'OK', 'just outside it is a reading');
    assert.strictEqual(status(-0.06), 'OK');
    // A real panel must be untouched.
    for (const v of [28.4, 31.39, 60, 149.9, -39.9]) {
      assert.strictEqual(status(v), 'OK', `${v} C is a real reading`);
    }
    // The band still owns its own cases.
    assert.strictEqual(status(-273), 'Sensor_Error');
    assert.strictEqual(status(151), 'Sensor_Error');
    assert.strictEqual(status(25, 'err'), 'Communication_Error');
  });

  await t.test('it stops the EMA poisoning that produced the alarm', () => {
    // The whole point, end to end: 2h of fabricated zeros then real readings.
    const lim = resolveSensorLimits({ sensor_fault: { sensor_error_above_c: 150 } });
    const tau = 20 * 60, step = 0.5;
    const run = (useSentinel) => {
      let ema = null, ror = 0;
      const feed = (v) => {
        const freeze = !Number.isFinite(v) || v > lim.maxC || v < lim.minC ||
          (useSentinel && lim.zeroEpsC != null && Math.abs(v) <= lim.zeroEpsC);
        if (ema === null) { if (!freeze) ema = v; return; }
        if (!freeze) { ema += Math.min(1, step / tau) * (v - ema); ror = (v - ema) / tau * 3600; }
      };
      for (let i = 0; i < 2 * 3600 / step; i += 1) feed(0);      // dead period
      for (let i = 0; i < 12 * 60 / step; i += 1) feed(28.4);    // readings resume
      return { ema, ror };
    };
    const before = run(false);
    const after = run(true);
    assert.ok(before.ror > 40, `without the sentinel RoR reaches ${before.ror.toFixed(2)} (observed ~47)`);
    assert.ok(Math.abs(after.ror) < 0.01, `with it RoR stays ${after.ror.toFixed(2)}`);
    assert.ok(Math.abs(after.ema - 28.4) < 0.01, 'the EMA initialises from the first REAL reading');
  });
});
