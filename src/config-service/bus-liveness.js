'use strict';

/**
 * When each RS-485 segment was last heard from — a MODULE SINGLETON, not context.
 *
 * WHY NOT `flow.set` (2026-10-08). `Tag Bus2` stamped `flow.set('bus2_last_frame_ms',
 * Date.now())` on **every bus2 frame**, which is the exact thing the
 * `Diag Reading Cache` node's own comment warns against one tab over:
 *
 *   "A context store is chosen by `contextStorage.default`, which applies to
 *    node, flow AND global scope alike, and on these panels that default is
 *    localfilesystem - so `flow.set(...)` here would put an SD write on every
 *    reading."
 *
 * The store caches, so the CPU cost per call is small — but it marks the flow
 * context dirty on every frame, so the whole context file is rewritten at every
 * flush, for ever. Small random writes to an SD card are the wear pattern this
 * project has already restructured the historian and the kiosk profile to avoid.
 *
 * Bus1 never had this problem: its liveness lives inside a `trigger` node, which
 * keeps its own state. The asymmetry arrived with bus2 and is invisible until
 * someone goes looking, which is why it is now a named module with tests.
 *
 * KEYED BY BUS, not a pair of bus2-specific functions: a third segment must not
 * need a third copy of this, and bus1 can move onto it whenever its legacy
 * trigger is retired.
 *
 * Module scope is the fourth place this project has landed on the same answer
 * (the blacklist tracker, the BMS service, the diagnostics reading cache). It
 * dies with the process, which is correct — liveness is a statement about *now*,
 * and a value that survived a restart would assert the bus was alive during a
 * period when nothing was polling it at all.
 */

const lastFrameMs = new Map();

/**
 * Record that a frame arrived on a segment. Called on the per-frame path, so it
 * does exactly one Map write and nothing else.
 * @param {string} busId
 * @param {number} [nowMs]
 */
function noteFrame(busId, nowMs = Date.now()) {
  if (!busId) return;
  lastFrameMs.set(busId, nowMs);
}

/**
 * When this segment was last heard from, or `null` if never.
 *
 * NULL IS NOT ZERO, deliberately. The caller treats "never seen" as silent and
 * resends the job, which is the right move at boot; distinguishing it from a
 * genuine timestamp of 0 is the same sentinel-collision lesson the Diagnostics
 * UI-presence gate learned when it used 0 for "never opened".
 * @param {string} busId
 * @returns {number|null}
 */
function lastFrame(busId) {
  const v = lastFrameMs.get(busId);
  return typeof v === 'number' ? v : null;
}

/**
 * Milliseconds since the last frame on this segment, or `null` if never seen.
 * The watchdog wants the age, not the stamp; computing it here keeps the
 * "never seen" case from being re-derived (and re-fumbled) at each call site.
 */
function silentForMs(busId, nowMs = Date.now()) {
  const last = lastFrame(busId);
  return last === null ? null : Math.max(0, nowMs - last);
}

/** Every segment seen since boot, for diagnostics. */
function snapshot(nowMs = Date.now()) {
  const out = {};
  for (const [busId, ts] of lastFrameMs) {
    out[busId] = { last_frame_ms: ts, silent_for_ms: Math.max(0, nowMs - ts) };
  }
  return out;
}

/** Tests only. */
function _resetForTests() {
  lastFrameMs.clear();
}

module.exports = { noteFrame, lastFrame, silentForMs, snapshot, _resetForTests };
