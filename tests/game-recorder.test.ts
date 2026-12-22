// The live recorder (lib/game-recorder.ts): what counts as a purchase or a sale, CS@10, and one record per game.
// Offline: the item catalog is set by hand and every game ends with a result, so the League client is never asked.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/game-recorder.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import type { GameRecord, LiveGameSnapshot, PlayerFocus } from "@/lib/types";

const memory = mkdtempSync(path.join(tmpdir(), "rift-lens-recorder-"));
process.env.RIFT_LENS_MEMORY_DIR = memory;
after(() => rmSync(memory, { recursive: true, force: true }));

const { evaluateFocus, recordSnapshot, soldItemIdsForGame } = await import("@/lib/game-recorder");

type Info = { cost: number; from: number[]; into: number[]; gift?: boolean; pet?: boolean };
const info = (cost: number, from: number[] = [], extra: Partial<Info> = {}): Info => ({ cost, from, into: [], ...extra });
const recorder = (globalThis as unknown as { __riftLensRecorderV1: { busy: boolean; catalog: Promise<Map<number, Info>>; sessions: Map<string, unknown>; activeKey: string | null } }).__riftLensRecorderV1;
recorder.catalog = Promise.resolve(new Map<number, Info>([
  [1055, info(450)], [1042, info(250)], [1018, info(600)], [1001, info(300)], [3006, info(1100, [1001, 1042, 1042])], [3009, info(1000, [1001])], [3170, info(1000, [3009])],
  [2422, info(300, [], { gift: true })], [3600, info(0, [], { gift: true })], [1101, info(450, [], { pet: true })],
  [1058, info(1200)], [2420, info(1600)], [2421, info(1600)], [3157, info(3250, [1058, 2420])], [3094, info(2650, [1018])],
]));

const NAMES: Record<number, string> = {
  1055: "Doran's Blade", 1042: "Dagger", 1018: "Cloak of Agility", 1001: "Boots", 3006: "Berserker's Greaves", 3009: "Boots of Swiftness", 3170: "Swiftmarch", 2422: "Slightly Magical Footwear",
  3600: "Kalista's Black Spear", 1101: "Scorchclaw Pup", 1058: "Needlessly Large Rod", 2420: "Seeker's Armguard", 2421: "Shattered Armguard", 3157: "Zhonya's Hourglass", 3094: "Rapid Firecannon",
};
/** An item id, or a negative one for boots the live screen worked out from move speed. */
const item = (id: number) => ({ id: Math.abs(id), name: NAMES[Math.abs(id)], count: 1, price: 300, description: "", ...(id < 0 ? { bootsSlot: true } : {}) });

function snapshot(gameId: string, time: number, items: number[], extra: { cs?: number; result?: "win" | "loss"; basis?: string } = {}) {
  return {
    status: "live", gameId, game: { mode: "SWIFTPLAY", modeLabel: "Swiftplay", time },
    activePlayer: { champion: "Xayah", position: "BOTTOM", riotId: "Me#1", name: "Me", items: items.map(item), isDead: false, cs: extra.cs ?? 0, kills: 1, deaths: 0, assists: 2, level: 9, currentGold: 300 },
    allies: [], enemies: [{ champion: "Jinx", riotId: "E#1", name: "E" }], laneOpponent: { champion: "Jinx" }, matchup: { basis: extra.basis ?? "riot-position", note: "" },
    deathSources: [], recentEvents: [], deathMoment: null, gameResult: extra.result ?? null,
  } as unknown as LiveGameSnapshot;
}

async function feed(...snapshots: LiveGameSnapshot[]) {
  for (const entry of snapshots) {
    recordSnapshot(entry);
    while (recorder.busy) await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
const files = (gameId: string) => readdirSync(path.join(memory, "games")).filter((name) => name.includes(gameId) && name.endsWith(".json"));
const stored = (gameId: string) => JSON.parse(readFileSync(path.join(memory, "games", files(gameId)[0]), "utf8")) as GameRecord;
const log = (record: GameRecord) => record.purchases.map((entry) => `${entry.kind} ${entry.item}`);

test("boots in the role-quest slot come and go without a sale, and are bought once", async () => {
  const game = "aaaa000000000001";
  await feed(
    snapshot(game, 5, [1055]), snapshot(game, 400, [1055, 3006]), snapshot(game, 900, [1055, -3006]),
    snapshot(game, 1000, [1055, 1018]), snapshot(game, 1060, [1055, 1018, -3006]), snapshot(game, 1120, [1055, 1018, -3170]), snapshot(game, 1180, [1055, 1018, -3006]),
  );
  assert.deepEqual(soldItemIdsForGame(game), [], "the live screen stops recommending boots after a boots sale");
  await feed(snapshot(game, 1200, [1055, 1018, -3006], { result: "win" }));
  const record = stored(game);
  assert.deepEqual(log(record).filter((entry) => /Berserker/.test(entry)), ["bought Berserker's Greaves"]);
  assert.ok(!record.purchases.some((entry) => entry.kind === "sold"));
});

test("a real sale is still recorded", async () => {
  const game = "aaaa000000000002";
  await feed(snapshot(game, 5, [1055]), snapshot(game, 600, [1055, 3094]), snapshot(game, 1200, [3094]), snapshot(game, 1300, [3094], { result: "loss" }));
  assert.deepEqual(log(stored(game)), ["bought Doran's Blade", "bought Rapid Firecannon", "sold Doran's Blade"]);
});

test("gifts, used-up jungle companions and a spent Seeker's Armguard are neither bought nor sold", async () => {
  const game = "aaaa000000000003";
  await feed(
    snapshot(game, 5, [1101]), snapshot(game, 300, [1101, 3600]), snapshot(game, 390, [1101, 2422, 2420]), snapshot(game, 640, [2422, 2420]), snapshot(game, 700, [3006, 2420]),
    snapshot(game, 880, [3006, 2421]), snapshot(game, 950, [3006, 3157]), snapshot(game, 1000, [3006, 3157], { result: "win" }),
  );
  assert.deepEqual(log(stored(game)), ["bought Scorchclaw Pup", "bought Seeker's Armguard", "bought Berserker's Greaves", "bought Zhonya's Hourglass"]);
});

test("restarting Rift Lens on the post-game screen does not record the game a second time", async () => {
  const game = "aaaa000000000004";
  await feed(snapshot(game, 5, [1055]), snapshot(game, 1200, [1055], { result: "win" }));
  const before = stored(game);
  recorder.sessions.clear();
  recorder.activeKey = null;
  await new Promise((resolve) => setTimeout(resolve, 1100)); // the clock is frozen: a new record would get another start second
  await feed(snapshot(game, 1201, [1055], { result: "win" }), snapshot(game, 1201, [1055], { result: "win" }));
  assert.equal(files(game).length, 1);
  assert.deepEqual(stored(game), before);
});

test("the biggest threat is not recorded as a lane opponent", async () => {
  const game = "aaaa000000000005";
  await feed(snapshot(game, 5, [], { basis: "highest-threat" }), snapshot(game, 1200, [], { basis: "highest-threat", result: "win" }));
  assert.equal(stored(game).laneOpponent, null);
});

test("CS@10 worked out between two polls stays a step of 10, like Riot's own readings", async () => {
  const game = "aaaa000000000006";
  await feed(snapshot(game, 5, []), snapshot(game, 580, [], { cs: 50 }), snapshot(game, 620, [], { cs: 60 }), snapshot(game, 1200, [], { cs: 90, result: "win" }));
  // Readings 50 and 60 stand for about 54.5 and 64.5, so 59.5 at 10:00.
  assert.equal(stored(game).csAt10, 50);
});

test("CS focus: a target inside the reading's step is too close to call", () => {
  const focus = { title: "Farm", metric: { kind: "csAt10", target: 75 } } as PlayerFocus;
  const met = (csAt10: number) => evaluateFocus(focus, { csAt10, deaths: [], durationSeconds: 1200 } as unknown as GameRecord)?.met;
  assert.deepEqual([met(60), met(70), met(80)], [false, null, true]);
});
