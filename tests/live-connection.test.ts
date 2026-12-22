// When the live page leaves a game that stopped answering (lib/live-connection.ts).
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/live-connection.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { MISSES_BEFORE_OFFLINE, missedPoll } from "@/lib/live-connection";

test("mid-game: a lagging client missing a few polls keeps the screen, a closed game leaves it", () => {
  for (let misses = 1; misses < MISSES_BEFORE_OFFLINE; misses++) assert.equal(missedPoll({ misses, gone: true, ended: false }).leave, false);
  assert.equal(missedPoll({ misses: MISSES_BEFORE_OFFLINE, gone: true, ended: false }).leave, true);
});

test("Rift Lens' own server restarting keeps the game on screen longer than League saying there is none", () => {
  assert.equal(missedPoll({ misses: MISSES_BEFORE_OFFLINE, gone: false, ended: false }).leave, false);
  assert.equal(missedPoll({ misses: 60, gone: false, ended: false }).leave, true);
});

test("after the result the feed closing is expected: the takeaways move to the waiting screen at once", () => {
  assert.equal(missedPoll({ misses: 1, gone: true, ended: true }).leave, true);
  assert.equal(missedPoll({ misses: 60, gone: false, ended: true }).leave, false);
});
