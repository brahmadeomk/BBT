'use strict';

/**
 * Bus liveness as a MODULE SINGLETON, not flow context (2026-10-08).
 *
 * `Tag Bus2` stamped `flow.set('bus2_last_frame_ms', Date.now())` on every bus2
 * frame — the exact thing the Diag Reading Cache node's own comment warns
 * against, because `contextStorage.default` on these panels is localfilesystem,
 * so a per-frame write marks the flow context dirty and has the whole file
 * rewritten at every flush, for ever. Bus1 never hit it: its liveness lives
 * inside a `trigger` node.
 */

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const bl = require('../../src/config-service/bus-liveness');

beforeEach(() => bl._resetForTests());

describe('bus liveness', () => {
  test('records and reads back a frame stamp', () => {
    bl.noteFrame('bus2', 1000);
    assert.equal(bl.lastFrame('bus2'), 1000);
    assert.equal(bl.silentForMs('bus2', 1500), 500);
  });

  test('NEVER SEEN is null, not 0', () => {
    // The sentinel-collision lesson from the Diagnostics UI-presence gate: 0
    // would read as "heard from at epoch", and a watchdog comparing `now - 0`
    // gets a huge age by luck rather than by meaning. Null forces the caller to
    // decide, which at boot means "resend".
    assert.equal(bl.lastFrame('bus2'), null);
    assert.equal(bl.silentForMs('bus2', 5000), null);
  });

  test('segments are independent - bus1 traffic never makes bus2 look alive', () => {
    // The failure the per-segment watchdog exists to prevent: a shared liveness
    // stamp let either Nano keep the other looking healthy.
    bl.noteFrame('bus1', 1000);
    assert.equal(bl.lastFrame('bus2'), null);
    assert.equal(bl.silentForMs('bus1', 1000), 0);
  });

  test('keyed by bus, so a third segment needs no new code', () => {
    bl.noteFrame('bus3', 42);
    assert.equal(bl.lastFrame('bus3'), 42);
  });

  test('a later frame moves the stamp forward', () => {
    bl.noteFrame('bus2', 1000);
    bl.noteFrame('bus2', 9000);
    assert.equal(bl.silentForMs('bus2', 9000), 0);
  });

  test('a clock that steps backwards cannot produce a negative age', () => {
    // NTP corrections happen, and this panel was found three days out once.
    // A negative age would read as "the future" and silence the watchdog.
    bl.noteFrame('bus2', 9000);
    assert.equal(bl.silentForMs('bus2', 1000), 0);
  });

  test('an empty bus id is ignored rather than creating a phantom segment', () => {
    bl.noteFrame(undefined, 1000);
    bl.noteFrame('', 1000);
    assert.deepEqual(bl.snapshot(1000), {});
  });

  test('snapshot reports every segment seen since boot', () => {
    bl.noteFrame('bus1', 1000);
    bl.noteFrame('bus2', 2000);
    assert.deepEqual(bl.snapshot(3000), {
      bus1: { last_frame_ms: 1000, silent_for_ms: 2000 },
      bus2: { last_frame_ms: 2000, silent_for_ms: 1000 },
    });
  });
});

describe('the watchdog decision this drives', () => {
  const SILENCE_MS = 30000;
  // Mirrors Bus2 Silence Watchdog: resend when never seen, or quiet too long.
  const wouldResend = (now) => {
    const s = bl.silentForMs('bus2', now);
    return !(s !== null && s < SILENCE_MS);
  };

  test('at boot, before any frame, it resends', () => {
    assert.equal(wouldResend(1000), true);
  });

  test('a live segment is left alone', () => {
    bl.noteFrame('bus2', 1000);
    assert.equal(wouldResend(1000 + SILENCE_MS - 1), false);
  });

  test('past the silence window it resends', () => {
    bl.noteFrame('bus2', 1000);
    assert.equal(wouldResend(1000 + SILENCE_MS + 1), true);
  });
});
