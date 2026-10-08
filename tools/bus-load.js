#!/usr/bin/env node
'use strict';

// What the PANEL has to process, across all RS-485 segments at once.
//
// Why this exists: R10 and R16 are both strictly PER BUS. R10 asks "does this
// segment's sweep fit inside its own poll interval?", R16 asks "is this segment
// electrically overloaded?". Neither asks the question that sets the Pi's CPU
// load — how many frames per second arrive in TOTAL — so two segments can each
// pass with comfortable headroom while together doubling the work the single
// Node-RED thread must do, and nothing warns.
//
// The trap this exists to make visible: a bus commissioned at a low
// `inter_frame_ms` looks BETTER by every rule the panel validates (more R10
// headroom, because its sweep is quicker) while costing far more CPU.
//
// And `inter_frame_ms` is the knob, not `poll_interval_s`: the UI shows the
// poll interval and R10 validates it, but `compileNanoJob` emits
// comm = [inter_frame_ms x 1000, baud, timeout_ms] — the poll interval never
// reaches the Nano at all.
//
// Usage:
//   node tools/bus-load.js                     # the applied config
//   node tools/bus-load.js --root=/var/busduct/cfg
//   node tools/bus-load.js --target=4          # suggest inter_frame_ms for 4 frames/s total
//   node tools/bus-load.js --count-disabled    # include switched-off devices
//   node tools/bus-load.js --json
//
// Reports only. It never writes config: `inter_frame_ms` is commissioning
// reality and belongs to whoever knows the site's wiring and required refresh
// rate.

const { ConfigStore } = require('../src/config-service/store');
const { validateModbusJoints } = require('../src/config-service/validate-modbus-joints');
const { validateAlarms } = require('../src/config-service/validate-alarms');
const { validateIntegration } = require('../src/config-service/validate-integration');
const { computeBusLoad, suggestInterFrameMs } = require('../src/config-service/bus-load');

const args = process.argv.slice(2);
const flag = (name, dflt) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : dflt;
};
const has = (name) => args.includes(`--${name}`);

const root = flag('root', '/var/busduct/cfg');
const countDisabled = has('count-disabled');
const target = flag('target', null);

let doc;
let source;
try {
  const store = new ConfigStore({
    root,
    validators: { modbus_joints: validateModbusJoints, alarms: validateAlarms, integration: validateIntegration },
  });
  // SAY WHICH DOCUMENT THIS IS. `readDomain` silently falls back to the
  // last-known-good snapshot when the primary fails validation, and the first
  // run of this tool reported LKG numbers as though they were the applied
  // config - a report that cannot be trusted is worse than no report.
  const read = store.readDomain('modbus_joints');
  doc = read.doc;
  source = read.source;
} catch (e) {
  console.error(`Could not read the applied config from ${root}: ${e.message}`);
  console.error('Pass --root=<dir> if this panel keeps it elsewhere.');
  process.exit(1);
}
if (!doc || !doc.modbus) {
  // `source: 'none'` means the file was found and REJECTED, which is a very
  // different thing to say than "no document" - it sends an engineer looking
  // for a missing file instead of a failing rule.
  if (source === 'none') {
    console.error(`The cfg/modbus document under ${root} exists but does not validate,`);
    console.error('and there is no last-known-good snapshot to fall back to.');
    console.error('Run the validator to see which rule rejects it:');
    console.error(`  node -e "const{ConfigStore}=require('./src/config-service/store');` +
                  `const{validateModbusJoints}=require('./src/config-service/validate-modbus-joints');` +
                  `console.log(JSON.stringify(validateModbusJoints(require('${root}/modbus_joints.json')).errors,null,1))"`);
  } else {
    console.error(`No cfg/modbus document under ${root}.`);
  }
  process.exit(1);
}

const load = computeBusLoad(doc, { countDisabled });

if (has('json')) {
  console.log(JSON.stringify({ source, ...load, suggestions: target ? suggestInterFrameMs(doc, Number(target), { countDisabled }) : [] }, null, 2));
  process.exit(0);
}

const pad = (v, n) => String(v).padStart(n);
console.log(`\nRS-485 load  (root ${root}${countDisabled ? ', including switched-off devices' : ''})`);
if (source === 'last-known-good') {
  // 'current' is the healthy value; only the LKG fallback is worth a banner.
  console.log('\n  ! Reading the LAST-KNOWN-GOOD snapshot, not the current document.');
  console.log('    The current one failed validation, so these numbers describe the last');
  console.log('    config that validated - NOT what the panel is running now.\n');
} else {
  console.log('');
}
console.log('  bus     port                    inter_frame   slaves   sweep      frames/s   R10');
console.log('  ' + '-'.repeat(84));
for (const b of load.buses) {
  const r10 = b.r10_fits
    ? `ok (${b.r10_headroom_pct}% headroom)`
    : `FAILS (sweep ${b.sweep_ms}ms > poll ${b.min_poll_ms}ms)`;
  console.log(
    `  ${b.bus_id.padEnd(7)} ${String(b.port ?? '-').padEnd(23)} ${pad(b.inter_frame_ms, 6)} ms  ${pad(b.slaves, 6)}  ${pad(b.sweep_ms, 7)}ms  ${pad(b.frames_per_sec, 9)}   ${r10}`
  );
}
console.log('  ' + '-'.repeat(84));
console.log(`  COMBINED${' '.repeat(40)}${pad(load.combined.slaves, 6)}             ${pad(load.combined.frames_per_sec, 9)}\n`);

console.log(`  ${load.combined.frames_per_sec} frames/s is the total message rate through the ONE thread that`);
console.log('  runs every function node. No validation rule checks this number:');
console.log('  R10 and R16 both look at one bus at a time.\n');

if (load.buses.length > 1) {
  const ifms = [...new Set(load.buses.map((b) => b.inter_frame_ms))];
  if (ifms.length > 1) {
    console.log('  ! The segments run at DIFFERENT inter_frame_ms. The faster one costs more');
    console.log('    CPU while showing MORE R10 headroom, which is the trap this tool exists');
    console.log('    for - a bus that looks healthier by every validated rule.\n');
  }
}

if (target) {
  const sug = suggestInterFrameMs(doc, Number(target), { countDisabled });
  console.log(`  To hold the panel at ${target} frames/s total:\n`);
  for (const s of sug) {
    console.log(
      `    ${s.bus_id.padEnd(7)} inter_frame_ms ${s.inter_frame_ms_now} -> ${s.inter_frame_ms_suggested}` +
      `   (${s.frames_per_sec_now} -> ${s.frames_per_sec_target} frames/s)`
    );
  }
  console.log('\n  Check each bus still passes R10 after the change - a longer inter_frame_ms');
  console.log('  lengthens the sweep, and R10 is what stops it outrunning the poll interval.\n');
}
