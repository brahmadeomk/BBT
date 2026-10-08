'use strict';

/**
 * What the PANEL has to process, across all segments at once.
 *
 * WHY THIS EXISTS (2026-10-08). R10 and R16 both loop
 * `for (const [busId, busSlaves] of slavesByBus)` — they are strictly per-bus.
 * R10 asks "does this segment's sweep fit inside its own poll interval?" and R16
 * asks "is this segment electrically overloaded?". Neither asks the question that
 * sets the Pi's CPU load: **how many frames per second arrive in total.**
 *
 * So two segments can each pass R10 with comfortable headroom while together
 * doubling the message rate the single Node-RED thread must decode, run
 * ProcessLogic over, and evaluate alarms against — and nothing warns. That is
 * exactly what happened when bus2 was connected to a panel already tuned on
 * bus1 alone.
 *
 * The decision log predicted it and the arithmetic is not subtle:
 *   "It does not cut CPU - two segments at 3.7 frames/s each is 7.4 frames/s
 *    of work."
 * Splitting devices across segments halves the SWEEP TIME (R10 headroom). It
 * does not halve CPU; it adds a second stream of the same work.
 *
 * REUSES R10's OWN HELPERS (`normalFrameMs`, `stragglerMs`) rather than
 * re-deriving the timing, for the reason stated at the top of
 * validate-modbus-joints.js: so the timing maths and the compiled job can never
 * disagree. A second, subtly different model of frame cost would be worse than
 * no model at all.
 *
 * This REPORTS. It does not validate: a combined-rate rule would be a new
 * edge rule (R18), and per the working agreement new rules go to the design
 * chat before they are built.
 */

const { normalFrameMs, stragglerMs, DEFAULTS } = require('./validate-modbus-joints');

/**
 * @param {object} doc - the applied cfg/modbus+joints document
 * @param {object} [opts]
 * @param {boolean} [opts.countDisabled=false] - include `enabled:false` devices.
 *   Default false: a disabled device is not polled (`compileNanoJob` omits it),
 *   so it costs nothing per second. R16 deliberately counts it, because
 *   *electrical* load is about what is wired on; frame rate is about what is
 *   actually being read. The two rules differ on purpose.
 * @returns {{buses: Array, combined: object}}
 */
function computeBusLoad(doc, { countDisabled = false } = {}) {
  const buses = doc?.modbus?.buses ?? [];
  const slaves = doc?.modbus?.slaves ?? [];

  const rows = [];
  for (const bus of buses) {
    const busSlaves = slaves.filter(
      (s) => s.bus_id === bus.bus_id && (countDisabled || s.enabled !== false)
    );
    // One sweep = every slave read once, plus the straggler allowance R10 adds.
    const sweepMs = busSlaves.reduce((sum, s) => sum + normalFrameMs(bus, s), 0) + stragglerMs(bus);
    // A FRAME is one Modbus transaction, and one message through the whole
    // Node-RED chain. A multi-channel unit is still ONE frame: the firmware
    // reads all of a unit's channels in a single transaction.
    const framesPerSweep = busSlaves.length;
    const framesPerSec = sweepMs > 0 ? (framesPerSweep * 1000) / sweepMs : 0;
    const minPollMs = busSlaves.length
      ? Math.min(...busSlaves.map((s) => (s.poll_interval_s ?? DEFAULTS.poll_interval_s) * 1000))
      : null;

    rows.push({
      bus_id: bus.bus_id,
      port: bus.port ?? null,
      // The knob that actually sets the rate. `poll_interval_s` is what the UI
      // shows and what R10 validates, but `compileNanoJob` emits
      // comm = [inter_frame_ms x 1000, baud, timeout_ms] - poll_interval_s
      // never reaches the Nano at all.
      inter_frame_ms: bus.inter_frame_ms ?? DEFAULTS.inter_frame_ms,
      baud: bus.baud ?? DEFAULTS.baud,
      slaves: busSlaves.length,
      sweep_ms: Math.round(sweepMs),
      frames_per_sec: round2(framesPerSec),
      min_poll_ms: minPollMs,
      // R10's own test, restated so one report answers both questions.
      r10_headroom_pct: minPollMs ? Math.round((1 - sweepMs / minPollMs) * 100) : null,
      r10_fits: minPollMs ? sweepMs <= minPollMs : true,
    });
  }

  const framesPerSec = rows.reduce((a, r) => a + r.frames_per_sec, 0);
  return {
    buses: rows,
    combined: {
      slaves: rows.reduce((a, r) => a + r.slaves, 0),
      frames_per_sec: round2(framesPerSec),
      // The number nobody could see before: total messages per second through
      // the one thread that runs every function node.
      messages_per_sec: round2(framesPerSec),
    },
  };
}

/**
 * What `inter_frame_ms` each bus needs to hold the PANEL at a target frame rate.
 *
 * Solving per bus in isolation is what produced the problem, so the budget is
 * shared out across segments in proportion to their device count — the split
 * that lands every bus on the same per-device rate, rather than letting a short
 * segment run hot because it happens to fit its own poll interval.
 *
 * Returned as advice, never applied: `inter_frame_ms` is commissioning reality
 * and belongs to whoever knows the site's wiring and its required refresh rate.
 */
function suggestInterFrameMs(doc, targetFramesPerSec, opts = {}) {
  const { buses } = computeBusLoad(doc, opts);
  const total = buses.reduce((a, b) => a + b.slaves, 0);
  if (!total || !(targetFramesPerSec > 0)) return [];

  return buses
    .filter((b) => b.slaves > 0)
    .map((b) => {
      const share = (b.slaves / total) * targetFramesPerSec;   // frames/s for this bus
      // sweep = slaves x (inter_frame + wire) + straggler, and
      // frames/s = slaves x 1000 / sweep. Invert for the per-frame budget, then
      // subtract the wire time already inside normalFrameMs.
      const perFrameMsNow = b.slaves ? (b.sweep_ms / b.slaves) : 0;
      const wireMs = Math.max(0, perFrameMsNow - b.inter_frame_ms);
      const budgetMs = 1000 / (share / b.slaves) / b.slaves;   // ms per frame at the target
      const suggested = Math.max(0, Math.round(budgetMs - wireMs));
      return {
        bus_id: b.bus_id,
        inter_frame_ms_now: b.inter_frame_ms,
        inter_frame_ms_suggested: suggested,
        frames_per_sec_now: b.frames_per_sec,
        frames_per_sec_target: round2(share),
      };
    });
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

module.exports = { computeBusLoad, suggestInterFrameMs };
