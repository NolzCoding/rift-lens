// The shared research queue (lib/research-queue.ts): what runs first, how much at once, and what a failing provider does.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/research-queue.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { CodexRunError } from "@/lib/codex-runner";
import { patchFreshness, researchDue, sameChampion, sitePatch } from "@/lib/research-answer";
import { createResearchQueue, createResearchStore, type ResearchPriority } from "@/lib/research-queue";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup(provider = "claude") {
  const world = { provider, clock: 1_000_000, started: [] as string[], done: new Map<string, (error?: Error) => void>() };
  const queue = createResearchQueue({ provider: async () => world.provider, now: () => world.clock });
  const ask = (id: string, priority: ResearchPriority, patch = "16.24") => queue.request({
    id, champion: id.split(":")[1], patch, label: id,
    run: () => { world.started.push(id); return new Promise((resolve, reject) => world.done.set(id, (error) => error ? reject(error) : resolve())); },
  }, priority);
  const finish = async (id: string, error?: Error) => { world.done.get(id)!(error); await tick(); };
  return { world, queue, ask, finish };
}
const limit = () => new CodexRunError("Claude's usage limit was reached.", "", "limit");

test("the champion being picked starts at once; the pool fills two places at most and waits its turn", async () => {
  const { world, queue, ask, finish } = setup();
  for (const name of ["A", "B", "C", "D"]) ask(`runes:${name}`, "ahead");
  await tick();
  assert.deepEqual(world.started, ["runes:A", "runes:B"], "36 pool researches on a new patch never run more than two at a time");
  ask("runes:Picked", "now");
  ask("matchups:Lane", "lane");
  await tick();
  assert.deepEqual(world.started.slice(2), ["runes:Picked"], "the pick does not wait for the pool; the lane does (3 at once)");
  await finish("runes:A");
  assert.equal(world.started.at(-1), "matchups:Lane", "lane matchups before the rest of the pool");
  assert.deepEqual(queue.waiting(), ["runes:C", "runes:D"]);
});

test("asking again never queues twice, but moves a waiting research forward", async () => {
  const { world, queue, ask } = setup();
  for (const name of ["A", "B", "C", "D"]) ask(`runes:${name}`, "ahead");
  ask("runes:D", "ahead");
  assert.deepEqual(queue.waiting(), ["runes:C", "runes:D"]);
  ask("runes:D", "now");
  await tick();
  assert.deepEqual(world.started, ["runes:A", "runes:B", "runes:D"]);
  assert.deepEqual(queue.waiting(), ["runes:C"]);
});

test("pool research waits while a champ select is open and runs one at a time during a game", async () => {
  const { world, queue, ask, finish } = setup();
  queue.saw("champSelect");
  ask("runes:A", "ahead"); ask("runes:B", "ahead");
  await tick();
  assert.deepEqual(world.started, []);
  world.clock += 20_000;
  queue.saw("game");
  queue.pump();
  await tick();
  assert.deepEqual(world.started, ["runes:A"]);
  world.clock += 20_000;
  await finish("runes:A");
  assert.deepEqual(world.started, ["runes:A", "runes:B"]);
});

test("a champion that was only hovered loses its place; one from the pool goes back to the pool's turn", async () => {
  const { queue, ask } = setup();
  for (const name of ["R1", "R2", "R3", "R4"]) ask(`runes:${name}`, "now");
  ask("runes:Hovered", "now");
  ask("runes:PoolChampion", "ahead"); ask("runes:PoolChampion", "now");
  ask("runes:Locked", "now");
  queue.pick("Locked");
  assert.deepEqual(queue.waiting(), ["runes:Locked", "runes:PoolChampion"]);
});

test("a usage limit pauses the whole queue: nothing else is tried, no champion loses a try, and it goes on afterwards", async () => {
  const { world, queue, ask, finish } = setup();
  await tick();
  for (const name of ["A", "B", "C", "D"]) ask(`runes:${name}`, "ahead");
  await tick();
  await finish("runes:A", limit());
  assert.match(queue.paused() || "", /usage limit/);
  await finish("runes:B", limit());
  assert.deepEqual(world.started, ["runes:A", "runes:B"], "C and D would only fail too");
  assert.equal(queue.status("runes:C", "16.24"), "failed", "not shown as about to run");
  for (let round = 0; round < 5; round++) {
    world.clock += 61 * 60_000;
    queue.pump();
    await tick();
    for (const id of queue.running()) await finish(id, limit());
  }
  world.clock += 61 * 60_000;
  queue.pump();
  await tick();
  assert.equal(queue.status("runes:A", "16.24"), "researching", "a five-hour limit used to end the patch's research for good after 3 failures");
  await finish("runes:A");
  assert.equal(queue.paused(), null);
});

test("switching the provider resumes a paused queue and gives failed champions a new try", async () => {
  const { world, queue, ask, finish } = setup("codex");
  queue.pump();
  await tick();
  ask("runes:Bad", "ahead");
  await tick();
  await finish("runes:Bad", new CodexRunError("The answer had no rune pages."));
  ask("runes:A", "ahead");
  await tick();
  await finish("runes:A", new CodexRunError("Codex is not signed in with ChatGPT.", "", "setup"));
  ask("runes:Bad", "ahead");
  assert.ok(queue.paused());
  assert.deepEqual(world.started, ["runes:Bad", "runes:A"]);
  world.provider = "claude";
  world.clock += 3_000;
  queue.pump();
  await tick();
  assert.equal(queue.paused(), null);
  ask("runes:Bad", "ahead");
  await tick();
  assert.deepEqual(world.started, ["runes:Bad", "runes:A", "runes:A", "runes:Bad"]);
});

test("a manual build refresh that gets an answer ends the pause (signed in again)", async () => {
  const { queue, ask, finish } = setup();
  ask("runes:A", "ahead");
  await tick();
  await finish("runes:A", new CodexRunError("Claude Code is not signed in.", "", "setup"));
  assert.ok(queue.paused());
  queue.track(Promise.resolve());
  await tick();
  assert.equal(queue.paused(), null);
  assert.equal(queue.status("runes:A", "16.24"), "researching");
});

test("an unusable answer is retried after 30 minutes and at most 3 times on a patch; Riot's data being down costs no try", async () => {
  const { world, queue, ask, finish } = setup();
  const bad = async (error: Error) => { ask("runes:A", "now"); await tick(); if (queue.running().length) await finish("runes:A", error); };
  await bad(new CodexRunError("Riot data is unavailable right now.", "", "data"));
  world.clock += 3 * 60_000;
  for (let round = 0; round < 5; round++) { await bad(new Error("no pages")); await bad(new Error("no pages")); world.clock += 31 * 60_000; }
  assert.equal(world.started.length, 4);
  assert.equal(queue.status("runes:A", "16.24"), "failed");
  ask("runes:A", "now", "17.1");
  await tick();
  assert.equal(world.started.length, 5, "a new patch starts over");
});

type Entry = { researchedOn: string; researchedAt: string; patch: string; champion: string };
async function store(kind: string, files: Entry[]) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "rift-lens-store-"));
  await mkdir(dir, { recursive: true });
  for (const entry of files) await writeFile(path.join(dir, `${entry.champion.toLowerCase()}.json`), JSON.stringify(entry));
  const asked: string[] = [];
  const queue = createResearchQueue({ provider: async () => "claude" });
  const result = createResearchStore<Entry, { champion: string }>({
    kind, dir: () => dir, queue, keyOf: ({ champion }) => champion.toLowerCase(), targetOf: (entry) => entry.champion ? { champion: entry.champion } : null,
    research: async ({ champion }) => { asked.push(champion); return { champion, researchedOn: "16.24.1", researchedAt: new Date().toISOString(), patch: "16.24" }; },
  });
  return { ...result, asked, queue };
}
const entry = (champion: string, researchedOn: string, patch: string, daysAgo: number): Entry => ({ champion, researchedOn, patch, researchedAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString() });

test("stored answers: a request made before they are read waits for them instead of researching everything again", async () => {
  const kept = await store("test-load", [entry("Known", "16.24.1", "16.24", 1)]);
  kept.request({ champion: "Known" }, "16.24.1");
  kept.request({ champion: "New" }, "16.24.1");
  await kept.ensureLoaded();
  await tick();
  await kept.queue.settled();
  assert.deepEqual(kept.asked, ["New"]);
  assert.equal(kept.state({ champion: "New" }, "16.24.1"), "fresh");
});

test("stored answers: the previous patch's numbers are called older, and looked up again after a few days", async () => {
  const kept = await store("test-previous", [entry("Today", "16.24.1", "16.23", 1), entry("LastWeek", "16.24.1", "16.23", 7), entry("Named", "16.24.1", "26.24", 7), entry("Old", "16.23.1", "16.23", 20)]);
  await kept.ensureLoaded();
  assert.deepEqual(["Today", "LastWeek", "Named", "Old"].map((champion) => kept.state({ champion }, "16.24.1")), ["stale", "stale", "fresh", "stale"]);
  for (const champion of ["Today", "LastWeek", "Named", "Old"]) kept.request({ champion }, "16.24.1");
  await tick();
  await kept.queue.settled();
  assert.deepEqual(kept.asked.sort(), ["LastWeek", "Old"]);
});

test("patches: Riot's year numbers (26.24) are Data Dragon's season numbers (16.24)", () => {
  assert.equal(sitePatch("Patch 26.24"), "16.24");
  assert.equal(sitePatch("16.24.1"), "16.24");
  assert.equal(sitePatch("latest"), null);
  assert.equal(patchFreshness("26.24", "16.24.1"), "current", "was called stale and ranked below older builds");
  assert.equal(patchFreshness("26.24", "17.1.1"), "previous");
  assert.equal(patchFreshness("26.20", "16.24.1"), "stale");
  assert.equal(researchDue(null, "16.24.1"), true);
});

test("an answer about another champion is not taken for this one; a site's short name is", () => {
  assert.ok(sameChampion("Nunu", "Nunu & Willump"));
  assert.ok(sameChampion("Kai'Sa", "Kaisa"));
  assert.ok(!sameChampion("Vi", "Viktor"));
  assert.ok(!sameChampion("Lux", "Jinx"));
  assert.ok(!sameChampion(undefined, "Jinx"));
});
