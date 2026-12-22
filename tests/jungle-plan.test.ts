// Jungle opening plans (lib/jungle-plan.ts): answers checked against Riot's items and the game's camps, camp sides per
// team, and which step of the plan a live game is at.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/jungle-plan.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { campSide, clockSeconds, junglePlanPrompt, planStep, validateJunglePlan } from "@/lib/jungle-plan";
import type { ItemCatalog, ItemInfo } from "@/lib/live-game";

const ITEMS: ItemInfo[] = [
  { id: 1102, name: "Gustwalker Hatchling", cost: 450 }, { id: 2003, name: "Health Potion", cost: 50 },
  { id: 1082, name: "Dark Seal", cost: 350 }, { id: 3145, name: "Hextech Alternator", cost: 1100 },
];
const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
const catalog: ItemCatalog = { version: "16.23.1", byId: new Map(ITEMS.map((item) => [item.id, item])), byName: new Map(ITEMS.map((item) => [norm(item.name), item])), fallback: false };
const answer = (overrides: Record<string, unknown> = {}) => ({
  champion: "Sylas", mode: "ranked", patch: "16.23", modeSpecific: true,
  sources: [{ url: "https://mobalytics.gg/lol/champions/sylas/jungle", site: "Mobalytics", read: "jungle path" }],
  start: { items: ["Gustwalker Hatchling", "Health Potion"], note: "Gustwalker for mobility" },
  clear: [
    { camp: "Red Brambleback", note: "smite" }, { camp: "Krugs", note: null }, { camp: "Raptors", note: null },
    { camp: "Murk Wolves", note: null }, { camp: "Blue Sentinel", note: null }, { camp: "Gromp", note: null },
  ],
  afterClear: { time: "3:15", note: "Take Scuttle or gank top" },
  firstBack: { time: "4:30", gold: 1250, buy: ["Dark Seal", "Made Up Orb"], note: null },
  secondClear: { side: "top", note: "Clear top side, then Grubs" },
  tips: ["Hold W for sustain"], notes: "",
  ...overrides,
});

test("a good answer keeps real items and camps; unknown items are dropped and recorded", () => {
  const result = validateJunglePlan(answer(), "Sylas", "ranked", catalog);
  assert.ok(result.ok, result.ok ? "" : result.reason);
  assert.deepEqual(result.plan.start.items.map((item) => item.name), ["Gustwalker Hatchling", "Health Potion"]);
  assert.deepEqual(result.plan.firstBack.buy.map((item) => item.name), ["Dark Seal"]);
  assert.ok(result.plan.dropped.some((line) => /Made Up Orb/.test(line)));
  assert.equal(result.plan.afterClear.time, 195);
  assert.equal(result.plan.firstBack.time, 270);
  assert.equal(result.plan.clear.length, 6);
});

test("made-up camps and repeats are dropped; fewer than 2 real camps rejects the plan", () => {
  const result = validateJunglePlan(answer({ clear: [{ camp: "Red Brambleback" }, { camp: "Baron" }, { camp: "Krugs" }, { camp: "Krugs" }] }), "Sylas", "ranked", catalog);
  assert.ok(result.ok);
  assert.deepEqual(result.plan.clear.map((step) => step.camp), ["Red Brambleback", "Krugs"]);
  assert.equal(validateJunglePlan(answer({ clear: [{ camp: "Red Brambleback" }] }), "Sylas", "ranked", catalog).ok, false);
});

test("a plan for another champion is rejected; a patch named by year is stored as Data Dragon's number", () => {
  assert.equal(validateJunglePlan(answer({ champion: "Lee Sin" }), "Sylas", "ranked", catalog).ok, false);
  const named = validateJunglePlan(answer({ patch: "26.23" }), "Sylas", "ranked", catalog);
  assert.ok(named.ok);
  assert.equal(named.plan.patch, "16.23");
});

test("Swiftplay: a plan without a Swiftplay source is marked as the ranked one; times are checked", () => {
  const result = validateJunglePlan(answer({ mode: "swiftplay", modeSpecific: false, afterClear: { time: "99:00", note: "x" } }), "Sylas", "swiftplay", catalog);
  assert.ok(result.ok);
  assert.equal(result.plan.modeSpecific, false);
  assert.equal(result.plan.afterClear.time, null, "out-of-range time dropped");
  assert.equal(clockSeconds("abc"), null);
  assert.match(junglePlanPrompt("Sylas", "swiftplay", "16.23.1"), /If no source covers Swiftplay/);
});

test("camp sides follow the team: blue team's red buff is bot side, red team's is top side", () => {
  assert.equal(campSide("Red Brambleback", "ORDER"), "bot");
  assert.equal(campSide("Red Brambleback", "CHAOS"), "top");
  assert.equal(campSide("Blue Sentinel", "ORDER"), "top");
  assert.equal(campSide("Gromp", "CHAOS"), "bot");
  assert.equal(campSide("Scuttle Crab", "ORDER"), "river");
  assert.equal(campSide("Krugs", null), null);
});

test("live step: start before the camps, the clear, after it, the back until its item is bought, then the second clear", () => {
  const result = validateJunglePlan(answer(), "Sylas", "ranked", catalog);
  assert.ok(result.ok);
  const plan = result.plan;
  assert.equal(planStep(plan, 40, []), "start");
  assert.equal(planStep(plan, 150, []), "clear");
  assert.equal(planStep(plan, 210, []), "afterClear");
  assert.equal(planStep(plan, 300, []), "firstBack");
  assert.equal(planStep(plan, 300, [1082]), "secondClear", "Dark Seal bought: the back is done");
  assert.equal(planStep(plan, 600, [1082]), "done");
});

test("live: a Swiftplay jungler with Smite gets the stored Swiftplay plan, the team side and the current step; no Smite, no plan", async () => {
  const { mkdtemp, mkdir, rm, writeFile } = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { getItemCatalog, normalizeLiveData } = await import("@/lib/live-game");
  const real = await getItemCatalog();
  if (real.byId.size < 100) return; // Data Dragon unreachable
  const memory = await mkdtemp(path.join(os.tmpdir(), "rift-lens-jungle-"));
  process.env.RIFT_LENS_MEMORY_DIR = memory;
  try {
    const checked = validateJunglePlan(answer({ champion: "Warwick", mode: "swiftplay", start: { items: ["Gustwalker Hatchling"], note: null }, firstBack: { time: "4:30", gold: null, buy: ["Tiamat"], note: null } }), "Warwick", "swiftplay", real);
    assert.ok(checked.ok);
    await mkdir(path.join(memory, "jungle-plans"), { recursive: true });
    await writeFile(path.join(memory, "jungle-plans", "warwick-swiftplay.json"), JSON.stringify({ ...checked.plan, researchedAt: "2026-11-28T00:00:00.000Z", researchedOn: real.version, model: "test", durationMs: 0 }));
    const player = (who: string, champion: string, team: string, position: string, spells: string[] = []) => ({
      championName: champion, riotId: `${who}#EUW`, summonerName: who, team, position, level: 3, isDead: false, respawnTimer: 0,
      scores: { kills: 0, deaths: 0, assists: 0, creepScore: 8 }, items: [], summonerSpells: { summonerSpellOne: { displayName: spells[0] || "Flash" }, summonerSpellTwo: { displayName: spells[1] || "Ignite" } },
    });
    const game = (spells: string[]) => ({
      activePlayer: { riotId: "Me#EUW", summonerName: "Me", currentGold: 950, level: 3, championStats: { currentHealth: 900, maxHealth: 900 } },
      allPlayers: [player("Me", "Warwick", "ORDER", "JUNGLE", spells), player("A1", "Lux", "ORDER", "UTILITY"), player("E1", "Jinx", "CHAOS", "BOTTOM")],
      events: { Events: [] }, gameData: { gameMode: "SWIFTPLAY", gameTime: 150, mapName: "Map11", mapNumber: 11 },
    });
    const snap = await normalizeLiveData(game(["Flash", "Smite"]) as never, { loadBrief: async () => null, soldItemIds: () => [] });
    assert.equal(snap.junglePlan?.mode, "swiftplay");
    assert.equal(snap.junglePlan?.team, "ORDER");
    assert.equal(snap.junglePlan?.step, "clear");
    assert.deepEqual(snap.junglePlan?.plan?.clear.map((step) => step.camp).slice(0, 2), ["Red Brambleback", "Krugs"]);
    const laner = await normalizeLiveData(game(["Flash", "Ignite"]) as never, { loadBrief: async () => null, soldItemIds: () => [] });
    assert.equal(laner.junglePlan, undefined);
  } finally {
    await rm(memory, { recursive: true, force: true });
  }
});
