'use strict';

/**
 * Resolve the alarm thresholds that apply to ONE joint.
 *
 * WHY THIS EXISTS. `cfg/alarms` has had named threshold `profiles` since Slice 2,
 * `cfg/joints` has had `joints[].threshold_profile` to select one, and **A3
 * validates that the reference resolves**. None of it did anything. The Alarm
 * Manager read a single global (`busbartherm_system_config`) holding one flat
 * `{deltaT, ror, persistence}` and evaluated every joint on the panel against
 * it; no node in the flow referenced `threshold_profile` or `profiles` at all.
 * So an operator could set a per-joint profile, watch it validate, see it
 * written to the audit trail — and the panel would keep using the panel-wide
 * numbers. A silent no-op, and one that looks exactly like it is working.
 *
 * It is the same shape as the `poll_interval_s` trap found the day before
 * (2026-09-09): a value that is validated, displayed and stored, but never
 * reaches the code that acts on it. Validation proves a document is
 * self-consistent. It cannot prove anyone reads the field.
 *
 * FAIL-SAFE DIRECTION: this is a fire-safety monitor, so "no thresholds" must
 * never mean "no alarms". Every fallback here widens what is accepted rather
 * than narrowing it, and the last resort is the panel-wide set that was in use
 * before profiles were honoured — i.e. the worst case is exactly today's
 * behaviour, never silence. `null` is returned only when the config carries no
 * usable thresholds at ALL, which is the one case the caller already handles by
 * bailing out (`if (!cfg) return null`).
 *
 * WHAT IS NOT DONE HERE: partial profiles are not merged. The schema makes
 * `deltaT`, `ror` and `persistence` all required on a profile, so a profile is
 * complete by construction; a profile missing one of them is malformed, not a
 * request to inherit, and is rejected in favour of the default rather than
 * silently half-applied.
 */

const GROUPS = ['deltaT', 'ror', 'persistence'];

/** A usable threshold set has all three groups as objects. */
function isComplete(candidate) {
  if (!candidate || typeof candidate !== 'object') return false;
  return GROUPS.every((g) => candidate[g] && typeof candidate[g] === 'object');
}

/** Just the three threshold groups, so callers cannot accidentally depend on profile metadata. */
function pick(source, profileName, via, requested) {
  return {
    deltaT: source.deltaT,
    ror: source.ror,
    persistence: source.persistence,
    profile: profileName,
    via,
    // Only set when the chain did NOT give the joint what it asked for. Naming
    // the missing profile is the difference between "why is this on default?"
    // and "'hot_riser' is gone from cfg/alarms" - see describeProfile below.
    ...(requested ? { requested } : {}),
  };
}

/**
 * @param {object} runtimeCfg - the `busbartherm_system_config` value. Carries the
 *   flat `{deltaT, ror, persistence}` for the default profile (the legacy shape,
 *   still written so an older flow keeps working) and, since this change, a
 *   `profiles` map keyed by profile name.
 * @param {string|null|undefined} profileName - the joint's `threshold_profile`.
 * @returns {{deltaT:object, ror:object, persistence:object, profile:string, via:string}|null}
 *   `via` records WHICH rung of the chain answered, so the caller can surface a
 *   joint quietly running on the wrong thresholds instead of it being invisible.
 */
function resolveThresholds(runtimeCfg, profileName) {
  if (!runtimeCfg || typeof runtimeCfg !== 'object') return null;

  const profiles = runtimeCfg.profiles;
  const named = typeof profileName === 'string' ? profileName.trim() : '';

  // 1. The joint's own profile, when it exists and is complete.
  //    A joint that explicitly names 'default' reports `via: 'default'`, exactly
  //    as one that names nothing does: the thresholds are the same and neither
  //    is anomalous. `via` exists to make an unexpected resolution visible, so
  //    it must not distinguish two spellings of the ordinary case.
  if (named && profiles && typeof profiles === 'object') {
    const wanted = profiles[named];
    if (isComplete(wanted)) return pick(wanted, named, named === 'default' ? 'default' : 'profile');
  }

  // 2. The default profile. Reached when the joint names no profile, names one
  //    that has since been deleted, or names a malformed one. A3 rejects a
  //    dangling reference at apply time, but the two documents version
  //    independently: a profile can be removed from cfg/alarms while a joint
  //    still names it, and the panel must keep watching that joint.
  if (profiles && typeof profiles === 'object' && isComplete(profiles.default)) {
    const fell = Boolean(named) && named !== 'default';
    return pick(profiles.default, 'default', fell ? 'fallback_default' : 'default', fell ? named : null);
  }

  // 3. The flat legacy shape. This is what every panel carried before profiles
  //    were honoured, and what a panel still carries between a library update
  //    and the operator's next alarm-config apply. Dropping to it costs the
  //    per-joint distinction, never the alarm.
  if (isComplete(runtimeCfg)) {
    const fell = Boolean(named) && named !== 'default';
    return pick(runtimeCfg, 'default', fell ? 'fallback_flat' : 'flat', fell ? named : null);
  }

  return null;
}

/**
 * Build the `profiles` map that belongs on `busbartherm_system_config`.
 *
 * Kept beside the resolver so the writer and the reader of this shape cannot
 * drift — the same reason `nanoJobsEqual` lives next to `compileNanoJob`.
 * Returns `null` (not `{}`) when there is nothing worth publishing, so a caller
 * can spread it conditionally and leave the global's legacy shape untouched.
 */
function buildRuntimeProfiles(alarmsDoc) {
  const profiles = alarmsDoc?.profiles;
  if (!profiles || typeof profiles !== 'object') return null;

  const out = {};
  for (const [name, p] of Object.entries(profiles)) {
    if (!isComplete(p)) continue;
    out[name] = { deltaT: p.deltaT, ror: p.ror, persistence: p.persistence };
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Sensor plausibility limits — the band that decides whether a reading is a
 * MEASUREMENT or a FAULT.
 *
 * THE CEILING COMES FROM THE SENSOR, and until 2026-09-10 it did not. The flow
 * hardcoded 300 °C, inherited rather than derived, while `sensor_fault
 * .sensor_error_above_c` sat in the schema being validated and never read (the
 * same write-only pattern as `threshold_profile` and `poll_interval_s`).
 * The element is an NTC thermistor specified −80 … +150 °C, so a reading of
 * 151–300 could never be a true measurement — yet it was accepted as one and
 * passed to the alarms, the historian, the BMS image and the cloud. The one
 * number the band exists to catch was the one it let through.
 *
 * THE FLOOR IS NOT THE SENSOR'S, deliberately. Sensor capability (−80) and
 * application plausibility (what a busduct joint can actually be) are different
 * quantities and the band wants their INTERSECTION. On the low side the
 * application floor binds: no panel this ships into sees −40 °C, so −40 cannot
 * reject a real reading, while −80 would accept 40 more degrees of nonsense for
 * no gain. It is not configurable because the schema has no field for it —
 * adding one is a schema change, and the design chat owns those.
 *
 * A CONFIGURED CEILING IS RANGE-CHECKED against the schema's own 100–500 bounds
 * rather than trusted. This value is read from a mutable global, and a corrupt
 * or hand-edited one setting it to 99999 would silently disable fault detection
 * on a fire-safety monitor. Out-of-range means fall back, never obey.
 */
const DEFAULT_SENSOR_MAX_C = 150;
const DEFAULT_SENSOR_MIN_C = -40;
const CEILING_BOUNDS = { min: 100, max: 500 }; // mirrors the schema

// THE SAME epsilon the ambient path has used since 2026-07-28, imported rather
// than restated so the two cannot drift apart. A busduct joint in a live panel
// is never at 0.0 C; a Modbus register that reads exactly zero is the no-data
// value, not a measurement.
const { DEFAULT_ZERO_EPS } = require('../config-service/ambient-resolver');

function resolveSensorLimits(runtimeCfg) {
  const raw = runtimeCfg?.sensor_fault?.sensor_error_above_c;
  const usable =
    typeof raw === 'number' &&
    Number.isFinite(raw) &&
    raw >= CEILING_BOUNDS.min &&
    raw <= CEILING_BOUNDS.max;
  return {
    maxC: usable ? raw : DEFAULT_SENSOR_MAX_C,
    minC: DEFAULT_SENSOR_MIN_C,
    configured: usable,
    // The zero sentinel, completing the "band + zero" shape the ambient path
    // has had since 2026-07-28 and that ProcessLogic's own band comment already
    // cites. NOT configurable yet: `sensor_fault` is `additionalProperties:
    // false`, so a knob here is a schema change and schema changes go to the
    // design chat. A genuinely sub-zero site needs that knob (set it null and
    // raise the floor), which is the case to raise there.
    zeroEpsC: DEFAULT_ZERO_EPS,
  };
}

/**
 * The traceability suffix for a threshold-driven alarm description.
 *
 * WHY THIS EXISTS (2026-09-19, operator request, and the bug behind it). An
 * alarm reading `J01: RoR 3.10 >= 2` does not say WHICH threshold set produced
 * the 2, so an operator who has bound J01's zone to a profile cannot tell from
 * the alarm whether that binding is actually in service. On ESBUSBBT06 it was
 * not - the binding sat unapplied in the draft, the panel evaluated against
 * `default`, and the expected alarm never fired. A suffix naming the profile
 * makes the resolution self-evident on every surface the description reaches:
 * the HMI tables, the e-mail subject and body, the CSV export, the alarm
 * history and the cloud snapshot.
 *
 * The FALLBACK case is the one that earns its keep. `via: 'fallback_default'`
 * means the joint asked for a profile that is not in cfg/alarms - A3 rejects a
 * dangling reference at apply time, but the two domains version independently,
 * so a profile can be deleted out from under a joint and the panel keeps
 * watching it on `default`. That is invisible today and reads as a wrong
 * threshold rather than a missing profile.
 *
 * Nothing keys on an alarm description - dedupe is by instanceId and historian
 * matching by instanceId + raisedTs - so extending it is display-only, the same
 * reasoning recorded for describeJoint().
 *
 * @param {object|null} resolved - a resolveThresholds() result
 * @returns {string} '' when there is nothing to say, else a leading-space suffix
 */
function describeProfile(resolved) {
  if (!resolved || typeof resolved !== 'object') return '';
  const profile = typeof resolved.profile === 'string' ? resolved.profile : '';
  if (!profile) return '';
  // `requested` is present only when the joint did not get what it named.
  return resolved.requested
    ? ` [${profile} - '${resolved.requested}' not found]`
    : ` [${profile}]`;
}

module.exports = {
  resolveThresholds,
  describeProfile,
  buildRuntimeProfiles,
  resolveSensorLimits,
  DEFAULT_SENSOR_MAX_C,
  DEFAULT_SENSOR_MIN_C,
  DEFAULT_ZERO_EPS,
};
