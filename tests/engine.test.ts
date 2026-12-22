// Deterministic engine unit tests with synthetic inputs (ported from the swap/boots/resell scratch checks).
// Uses the real Data Dragon catalog; every test is skipped when it is unreachable.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/engine.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { configureItemGroups } from "@/lib/item-groups";
import { findItem, getItemCatalog, nextPurchaseToward, normalizeLiveData, resetGameMemory, type ItemCatalog, type RawLiveData } from "@/lib/live-game";
import { resolveBuys } from "@/lib/live-help-build";
import { configureChampionTraits } from "@/lib/champion-traits";
import { buildCheck, buildCheckLine, metaBuildFor, registerResearchedBuilds, researchedBuilds, type MetaBuild } from "@/lib/meta-builds";
import type { LiveGameSnapshot, PlayerBrief } from "@/lib/types";

import { caitlynResearched } from "./fixtures/meta";

// Exclusive item groups: the disk cache or the bundled table, never a background CommunityDragon download from a test.
configureItemGroups({ network: false });
// Champion traits from the bundled table only (no disk cache, no CommunityDragon download), so results are reproducible.
configureChampionTraits({ network: false, disk: false });
const catalog: ItemCatalog = await getItemCatalog();
// A jungle top build whose researched start is a jungle companion + Health Potion (the game-start tests).
const junglerResearched = (version: string): MetaBuild => ({
  ...caitlynResearched(version), champion: "Warwick", role: "JUNGLE", starting: ["Gustwalker Hatchling", "Health Potion"], cores: [], offMeta: [],
  slots: [
    { id: "first", label: "1st item", kind: "core", options: [{ item: "Blade of The Ruined King", pickRate: 60 }] },
    { id: "boots", label: "Boots", kind: "boots", options: [{ item: "Plated Steelcaps", pickRate: 60 }] },
    { id: "second", label: "2nd item", kind: "core", options: [{ item: "Sterak's Gage", pickRate: 50 }] },
  ],
});
// The Caitlyn BOTTOM top build these tests follow, registered as research for the current patch (lib/meta-builds.ts no
// longer holds curated champion data), and the jungle build above.
registerResearchedBuilds([caitlynResearched(catalog.version), junglerResearched(catalog.version)]);
const skip = catalog.byId.size < 100 ? "Data Dragon unreachable (fallback catalog)" : false;

const ID = {
  hexoptics: 2523, collector: 6676, berserkers: 3006, ldr: 3036, rfc: 3094, longSword: 1036, ie: 3031, bt: 3072,
  noonquiver: 6670, boots: 1001, ward: 3340, yunTal: 3032, ga: 3026,
};
const name = (id: number) => catalog.byId.get(id)?.name || String(id);

type It = number;
const player = (who: string, champ: string, team: string, position: string, items: It[] = [], opts: { k?: number; d?: number; dead?: boolean; level?: number } = {}) => ({
  championName: champ, riotId: `${who}#EUW`, summonerName: who, team, position, level: opts.level ?? 16, isDead: Boolean(opts.dead), respawnTimer: opts.dead ? 18 : 0,
  scores: { kills: opts.k ?? 0, deaths: opts.d ?? 0, assists: 0, creepScore: 150 },
  items: items.map((id) => ({ itemID: id, displayName: name(id), price: catalog.byId.get(id)?.cost || 0, count: 1 })),
});
function raw(items: It[], gold: number, time: number, opts: { dead?: boolean; level?: number } = {}): RawLiveData {
  const level = opts.level ?? 16;
  return {
    activePlayer: { riotId: "Me#EUW", summonerName: "Me", currentGold: gold, level, championStats: { currentHealth: opts.dead ? 0 : 900, maxHealth: 1700 } },
    allPlayers: [
      player("Me", "Caitlyn", "ORDER", "BOTTOM", items, { dead: opts.dead, level }),
      player("A1", "Lux", "ORDER", "UTILITY"), player("A2", "Viktor", "ORDER", "MIDDLE"), player("A3", "Darius", "ORDER", "TOP"), player("A4", "Vi", "ORDER", "JUNGLE"),
      player("E1", "Jhin", "CHAOS", "BOTTOM", [], { k: 8, d: 1 }), player("E2", "Soraka", "CHAOS", "UTILITY"), player("E3", "Zed", "CHAOS", "MIDDLE", [], { k: 5, d: 1 }),
      player("E4", "Aatrox", "CHAOS", "TOP"), player("E5", "Kha'Zix", "CHAOS", "JUNGLE", [], { k: 9, d: 2 }),
    ],
    events: { Events: opts.dead ? [{ EventID: 9, EventName: "ChampionKill", EventTime: time - 4, KillerName: "E3", VictimName: "Me", Assisters: ["E5"] }] : [] },
    gameData: { gameMode: "SWIFTPLAY", gameTime: time, mapName: "Map11", mapNumber: 11 },
  };
}
const brief: PlayerBrief = {
  champion: "Caitlyn", gamesOnChampion: 2, winRateOnChampion: 1, usualBuild: ["Hexoptics C44", "The Collector"], usualBuildGames: 2, pinnedBuild: null, importedBuild: null,
  preferredItems: [], avoidItems: [], matchupNote: null, killerNotes: [], issues: [], focus: null, notes: [], lines: [],
};
// Every call is its own scenario on one shared roster: no steady signals or slotted boots from the previous call.
const run = (input: RawLiveData, sold: number[] = []) => { resetGameMemory(); return normalizeLiveData(input, { loadBrief: async () => brief, soldItemIds: () => sold }); };

function tree(id: number, out = new Set<number>(), depth = 0) {
  for (const child of catalog.byId.get(id)?.from || []) { out.add(child); if (depth < 4) tree(child, out, depth + 1); }
  return out;
}
const isUpgradedBoots = (id: number) => id !== ID.boots && Boolean(catalog.byId.get(id)?.tags?.includes("Boots"));
const allRecs = (snap: LiveGameSnapshot) => [...snap.recommendations, ...(snap.mobilityRecommendation ? [snap.mobilityRecommendation] : [])];
const pathText = (snap: LiveGameSnapshot) => snap.buildPath.steps.map((s) => `${s.item}(${s.status})`).join(" > ");

function assertNoSellRebuy(snap: LiveGameSnapshot) {
  const ownedPath = new Set(snap.buildPath.steps.filter((s) => s.status === "owned").map((s) => s.itemId));
  for (const rec of allRecs(snap)) {
    if (!rec.swapPlan) continue;
    const sell = rec.swapPlan.sellItemId;
    assert.ok(!tree(rec.itemId).has(sell), `swap for ${rec.item} sells ${rec.swapPlan.sellItem}, which is in its recipe tree`);
    assert.ok(!ownedPath.has(sell), `swap for ${rec.item} sells ${rec.swapPlan.sellItem}, an owned build-path step (${pathText(snap)})`);
  }
}

test("swap: 26m full inventory with a Long Sword never sells a recipe piece of the target", { skip }, async () => {
  const snap = await run(raw([ID.hexoptics, ID.collector, ID.berserkers, ID.ldr, ID.rfc, ID.longSword], 2900, 1560));
  assertNoSellRebuy(snap);
});

test("swap: 31m full inventory without boots never sells Hexoptics/Collector (owned path steps)", { skip }, async () => {
  const snap = await run(raw([ID.hexoptics, ID.collector, ID.ldr, ID.rfc, ID.ie, ID.bt], 3800, 1860));
  assertNoSellRebuy(snap);
  for (const rec of allRecs(snap)) {
    assert.notEqual(rec.swapPlan?.sellItemId, ID.hexoptics, `${rec.item} swap sells Hexoptics C44`);
    assert.notEqual(rec.swapPlan?.sellItemId, ID.collector, `${rec.item} swap sells The Collector`);
  }
});

test("sold: Hexoptics sold earlier this game is not recommended or put back on the path", { skip }, async () => {
  const snap = await run(raw([ID.collector, ID.berserkers], 2500, 1200), [ID.hexoptics]);
  assert.ok(!allRecs(snap).some((rec) => rec.itemId === ID.hexoptics), `recommendations include Hexoptics: ${allRecs(snap).map((r) => r.item).join(", ")}`);
  assert.ok(!snap.buildPath.steps.some((s) => s.itemId === ID.hexoptics && s.status !== "owned"), `path re-adds Hexoptics: ${pathText(snap)}`);
});

test("boots: dead at 9:00 with Noonquiver + Boots, 1480g: buyNow fits gold, no duplicate buys, goals consistent", { skip }, async () => {
  const snap = await run(raw([ID.noonquiver, ID.boots, ID.ward], 1480, 540, { dead: true, level: 9 }));
  const moment = snap.deathMoment;
  assert.ok(moment, "deathMoment is set while dead");
  const total = moment.buyNow.reduce((sum, buy) => sum + buy.cost, 0);
  assert.ok(total <= 1480, `buyNow ${total}g > 1480g`);
  assert.ok(!moment.buyNow.some((buy) => buy.itemId === ID.noonquiver), "buyNow re-buys Noonquiver");
  for (const goal of moment.goals) {
    assert.ok(goal.remainingAfter >= 0 && goal.remainingAfter === Math.max(0, goal.costNow - goal.spendNow), `goal ${goal.item} inconsistent: ${JSON.stringify(goal)}`);
    assert.ok(goal.spendNow <= goal.costNow, `goal ${goal.item} spends ${goal.spendNow} > costNow ${goal.costNow}`);
  }
});

test("boots: alive at 10:00 with Hexoptics done and no boots: upgraded boots are an early path step", { skip }, async () => {
  const snap = await run(raw([ID.hexoptics, ID.ward], 900, 600, { level: 10 }));
  const early = snap.buildPath.steps.filter((s) => s.status !== "owned").slice(0, 2);
  assert.ok(early.some((s) => isUpgradedBoots(s.itemId)), `no boots in the next 2 steps: ${pathText(snap)}`);
  assert.ok(snap.mobilityRecommendation && isUpgradedBoots(snap.mobilityRecommendation.itemId), "boots card missing");
});

test("boots: dead at 12:00 with Hexoptics, no boots, 2100g: shopping list starts on boots and fits gold", { skip }, async () => {
  const snap = await run(raw([ID.hexoptics, ID.ward], 2100, 720, { dead: true, level: 11 }));
  const moment = snap.deathMoment;
  assert.ok(moment, "deathMoment is set while dead");
  assert.ok(moment.buyNow.length > 0, "buyNow is empty with 2100g");
  assert.ok(moment.buyNow.reduce((sum, buy) => sum + buy.cost, 0) <= 2100, "buyNow exceeds gold");
  assert.ok(moment.buyNow.some((buy) => isUpgradedBoots(buy.itemId) || buy.itemId === ID.boots), `no boots purchase: ${moment.buyNow.map((b) => b.item).join(", ")}`);
});

test("boots: owning Berserker's Greaves means no boots step or boots card", { skip }, async () => {
  const snap = await run(raw([ID.hexoptics, ID.berserkers], 900, 700, { level: 11 }));
  assert.equal(snap.mobilityRecommendation, null);
  assert.ok(!snap.buildPath.steps.some((s) => s.status !== "owned" && isUpgradedBoots(s.itemId)), `unowned boots step: ${pathText(snap)}`);
});

test("objectives: Swiftplay at 5:00 shows Baron 12:00 and Elder 15:00, no grubs/herald/atakhan", { skip }, async () => {
  const snap = await run(raw([ID.noonquiver], 500, 300, { level: 6 }));
  const byId = new Map(snap.objectives.map((o) => [o.id, o]));
  assert.equal(byId.get("baron")?.nextSpawnAt, 720);
  assert.equal(byId.get("elder")?.nextSpawnAt, 900);
  for (const gone of ["grubs", "herald", "atakhan"] as const) assert.ok(!byId.has(gone), `Swiftplay shows ${gone}`);
});

// Top build (lib/meta-builds.ts): Caitlyn bottom follows the fixture build's slots; history only picks between a slot's options.
const runWith = (input: RawLiveData, usualBuild: string[]) => { resetGameMemory(); return normalizeLiveData(input, { loadBrief: async () => ({ ...brief, usualBuild }), soldItemIds: () => [] }); };
const unownedSteps = (snap: LiveGameSnapshot) => snap.buildPath.steps.filter((s) => s.status !== "owned").map((s) => s.item);

test("meta: a player who builds The Collector first gets The Collector in slot 1 (Hexoptics dropped)", { skip }, async () => {
  const snap = await runWith(raw([ID.ward], 500, 60, { level: 3 }), ["The Collector", "Hexoptics C44", "Rapid Firecannon"]);
  assert.equal(snap.buildPath.source, "meta", pathText(snap));
  assert.equal(snap.buildPath.steps[0]?.item, name(ID.collector), pathText(snap));
  assert.ok(!snap.buildPath.steps.some((s) => s.itemId === ID.hexoptics), `Hexoptics also on the path: ${pathText(snap)}`);
  assert.equal(snap.recommendations[0]?.itemId, ID.collector);
  assert.match(snap.buildPath.label, /your picks/);
});

test("meta: Yun Tal / Essence Reaver from history never enter the path; IE does", { skip }, async () => {
  const snap = await runWith(raw([ID.hexoptics, ID.berserkers], 500, 600, { level: 10 }), ["Hexoptics C44", "Yun Tal Wildarrows", "Essence Reaver", "The Collector"]);
  const names = snap.buildPath.steps.map((s) => s.item);
  assert.ok(!names.includes(name(ID.yunTal)) && !names.includes("Essence Reaver"), `off-meta item on the path: ${pathText(snap)}`);
  assert.equal(unownedSteps(snap)[0], name(ID.ie), pathText(snap));
  assert.equal(snap.recommendations[0]?.itemId, ID.ie);
});

test("meta: owned LDR fills the 3rd slot and Rapid Firecannon moves to the 4th", { skip }, async () => {
  const snap = await runWith(raw([ID.hexoptics, ID.berserkers, ID.ldr], 500, 900, { level: 12 }), ["Hexoptics C44", "The Collector"]);
  assert.ok(snap.buildPath.steps.some((s) => s.itemId === ID.ldr && s.status === "owned"), pathText(snap));
  // The fixture's enemies are fed and 4 levels up (heavy burst), so Guardian Angel moves up to the 4th completed item.
  const burstHeavy = snap.enemyProfile?.burstThreat.level === "heavy";
  assert.deepEqual(unownedSteps(snap).slice(0, 3), burstHeavy ? [name(ID.ie), name(ID.ga), name(ID.rfc)] : [name(ID.ie), name(ID.rfc), name(ID.ga)], pathText(snap));
  assert.equal(snap.buildPath.steps.filter((s) => s.itemId === ID.rfc).length, 1, pathText(snap));
});

test("meta: a started later item (Last Whisper toward LDR) is finished before Infinity Edge", { skip }, async () => {
  const lastWhisper = 3035;
  if (!catalog.byId.get(ID.ldr)?.from?.includes(lastWhisper)) return; // recipe changed on this patch
  const snap = await runWith(raw([ID.hexoptics, ID.berserkers, lastWhisper], 500, 800, { level: 11 }), ["Hexoptics C44", "The Collector"]);
  // The fixture's Soraka + Aatrox heal heavily: Mortal Reminder then claims the Last Whisper group (one item per inventory),
  // so the Last Whisper finishes into Mortal Reminder instead of Lord Dominik's Regards.
  const lastWhisperItem = snap.enemyProfile?.healing.level === "heavy" ? 3033 : ID.ldr;
  assert.deepEqual(unownedSteps(snap).slice(0, 2), [name(lastWhisperItem), name(ID.ie)], pathText(snap));
  assert.equal(snap.recommendations[0]?.itemId, lastWhisperItem);
  assert.ok(!snap.buildPath.steps.some((s) => s.itemId === (lastWhisperItem === ID.ldr ? 3033 : ID.ldr)), `both Last Whisper items on the path: ${pathText(snap)}`);
});

test("meta: an owned off-meta item stays an owned step and is never re-recommended", { skip }, async () => {
  const snap = await runWith(raw([ID.hexoptics, ID.berserkers, ID.yunTal], 500, 900, { level: 12 }), ["Hexoptics C44", "Yun Tal Wildarrows"]);
  assert.ok(snap.buildPath.steps.some((s) => s.itemId === ID.yunTal && s.status === "owned"), pathText(snap));
  assert.ok(!allRecs(snap).some((rec) => rec.itemId === ID.yunTal), "Yun Tal recommended again");
  assert.equal(unownedSteps(snap)[0], name(ID.ie), pathText(snap));
});

test("build check: off-meta habits and rarely finished core items carry the pick-rate facts", () => {
  const meta = metaBuildFor("Caitlyn", "BOTTOM")!;
  const check = buildCheck(meta, {
    finished: [{ item: "The Collector", games: 11 }, { item: "Rapid Firecannon", games: 5 }, { item: "Lord Dominik's Regards", games: 4 }, { item: "Yun Tal Wildarrows", games: 3 }, { item: "Essence Reaver", games: 2 }, { item: "Infinity Edge", games: 1 }, { item: "Jak'Sho, The Protean", games: 1 }],
    boots: [{ item: "Berserker's Greaves", games: 6 }, { item: "Boots of Swiftness", games: 4 }],
    games: 11,
  })!;
  assert.deepEqual(check.offMeta.map((row) => row.item), ["Boots of Swiftness", "Yun Tal Wildarrows", "Essence Reaver"]);
  assert.equal(check.offMeta[1].text, "Yun Tal Wildarrows: 4.6% of Caitlyns build it — you finished it in 3 of 11 games");
  assert.deepEqual(check.rareCore.map((row) => row.text), ["Infinity Edge: 87% of Caitlyns build it — you finished it in 1 of 11 games"]);
  assert.match(buildCheckLine(check), /^Build check \(top build 16\.20\): off-meta .*Yun Tal Wildarrows 3\/11 \(4\.6% of Caitlyns\).*rarely finished Infinity Edge 1\/11 \(87% of Caitlyns\)\.$/);
  assert.equal(metaBuildFor("Caitlyn", "MIDDLE")?.servedFor, "MIDDLE", "no mid entry: the bot build stands in");
  assert.equal(metaBuildFor("Caitlyn", "UTILITY"), null);
  assert.equal(metaBuildFor("Jinx", "BOTTOM"), null);
});

// HELP ME: AI buy options that sell an item only to buy it (or its recipe) back are dropped server-side.
function helpSnapshot(ids: number[], gold: number, path: Array<[number, "owned" | "next" | "later"]>) {
  return {
    activePlayer: { items: ids.map((id) => ({ id, name: name(id), count: 1, price: catalog.byId.get(id)?.cost || 0, description: "" })), currentGold: gold, champion: "Caitlyn", roles: ["Marksman"], damageProfile: "physical" },
    buildPath: { source: "history", label: "", steps: path.map(([id, status]) => ({ itemId: id, item: name(id), cost: catalog.byId.get(id)?.cost || 0, status })) },
    playerBrief: null,
  } as unknown as LiveGameSnapshot;
}

test("resell: AI 'sell Long Sword, buy Yun Tal' is dropped (Long Sword is in Yun Tal's tree)", { skip }, () => {
  const snapshot = helpSnapshot([ID.hexoptics, ID.collector, ID.berserkers, ID.ldr, ID.rfc, ID.longSword], 2900, [[ID.hexoptics, "owned"], [ID.collector, "owned"], [ID.yunTal, "next"], [ID.ie, "later"]]);
  const review = { buyOptions: [{ item: "Yun Tal Wildarrows", targetItem: "Yun Tal Wildarrows", timing: "next-recall" as const, reason: "Endgame swap: sell Long Sword for 245g, then buy Yun Tal Wildarrows for 3000g." }] };
  if (!tree(ID.yunTal).has(ID.longSword)) return; // recipe changed on this patch: the premise no longer holds
  assert.deepEqual(resolveBuys(review, snapshot, catalog).map((b) => b.item), []);
});

test("resell: AI 'sell Hexoptics for GA / boots' is dropped (owned path step); 'sell RFC for GA' is kept", { skip }, () => {
  const snapshot = helpSnapshot([ID.hexoptics, ID.collector, ID.ldr, ID.rfc, ID.ie, ID.bt], 3800, [[ID.hexoptics, "owned"], [ID.collector, "owned"], [ID.yunTal, "next"], [ID.ga, "later"]]);
  const bad = { buyOptions: [
    { item: "Guardian Angel", targetItem: "Guardian Angel", timing: "endgame-swap" as const, reason: "Conditional survival swap: sell Hexoptics C44 for 1960g, buy Guardian Angel for 3200g." },
    { item: "Berserker's Greaves", targetItem: "Berserker's Greaves", timing: "endgame-swap" as const, reason: "Boots checkpoint: sell Hexoptics C44 for 1960g, buy Berserker's Greaves for 1100g." },
  ] };
  assert.deepEqual(resolveBuys(bad, snapshot, catalog).map((b) => b.item), []);
  const good = { buyOptions: [{ item: "Guardian Angel", targetItem: "Guardian Angel", timing: "endgame-swap" as const, reason: "Sell Rapid Firecannon for 1855g, buy Guardian Angel." }] };
  assert.deepEqual(resolveBuys(good, snapshot, catalog).map((b) => b.item), ["Guardian Angel"]);
});

test("one build: an AI buy of a completed item off the build path is dropped; path steps are kept", { skip }, () => {
  const snapshot = helpSnapshot([ID.hexoptics, ID.berserkers], 3500, [[ID.hexoptics, "owned"], [ID.ie, "next"], [ID.rfc, "later"]]);
  const review = { buyOptions: [
    { item: "Guardian Angel", targetItem: "Guardian Angel", timing: "next-recall" as const, reason: "Changes your build: Guardian Angel instead of Rapid Firecannon." },
    { item: "Infinity Edge", targetItem: "Infinity Edge", timing: "next-recall" as const, reason: "Next build step." },
  ] };
  assert.deepEqual(resolveBuys(review, snapshot, catalog).map((b) => b.item), ["Infinity Edge"]);
});

// Counter-build from enemy signals inside the top build (last real game: squishy Pyke/Evelynn/MF/Tristana/Gwen team,
// Pyke fed with lethality; the path kept LDR and left Guardian Angel 6th).
const squishyPath = (snap: LiveGameSnapshot) => unownedSteps(snap);
test("meta: against a squishy team (no armor/HP stacking) armor penetration is not picked over another option", { skip }, async () => {
  const snap = await run(raw([ID.hexoptics, ID.berserkers], 500, 600, { level: 14 }));
  const steps = squishyPath(snap);
  assert.equal(snap.enemyProfile?.armorStack.level, "none", "fixture enemies carry no armor items");
  assert.ok(!steps.slice(0, 3).includes(name(ID.ldr)), `LDR should not be among the next three steps vs no armor: ${pathText(snap)}`);
});
test("meta: heavy burst (fed lethality assassin) moves Guardian Angel up to the 4th completed item", { skip }, async () => {
  const input = raw([ID.hexoptics, ID.berserkers], 500, 900, { level: 13 });
  const lethal = ["Youmuu's Ghostblade", "Edge of Night", "Serylda's Grudge"].map((item) => findItem(catalog, item)!.id);
  input.allPlayers = input.allPlayers!.map((p) => p.championName === "Zed" ? player("E3", "Zed", "CHAOS", "MIDDLE", lethal, { k: 9, d: 1, level: 16 }) : p);
  const snap = await run(input);
  assert.equal(snap.enemyProfile?.burstThreat.level, "heavy", "fed Zed with lethality is a heavy burst threat");
  const completed = snap.buildPath.steps.filter((s) => !isUpgradedBoots(s.itemId)).map((s) => s.item);
  assert.ok(completed.indexOf(name(ID.ga)) >= 0 && completed.indexOf(name(ID.ga)) <= 3, `GA should be the 4th completed item at the latest: ${pathText(snap)}`);
});

test("mode-copy ids: Swiftplay item ids (323075-style) count as the owned catalog item, never sold or re-bought", { skip }, async () => {
  const input = raw([ID.hexoptics, ID.collector, ID.berserkers], 1200, 18 * 60);
  for (const item of input.allPlayers![0].items!) item.itemID = 320000 + Number(item.itemID);
  const snap = await run(input);
  for (const id of [ID.hexoptics, ID.collector, ID.berserkers]) {
    assert.ok(snap.activePlayer.items.some((item) => item.id === id), `${name(id)} is owned under its catalog id`);
    const step = snap.buildPath.steps.find((entry) => entry.itemId === id);
    if (step) assert.equal(step.status, "owned", `${name(id)} path step is owned`);
    assert.ok(!snap.recommendations.some((rec) => rec.itemId === id), `${name(id)} is not recommended again`);
    assert.ok(!snap.recommendations.some((rec) => rec.swapPlan?.sellItemId === id && snap.buildPath.steps.some((entry) => entry.itemId === id)), `${name(id)} is not sold off the path`);
  }
});

test("a player whose items Riot answers with an error object owns nothing; the sample still works", { skip }, async () => {
  const input = raw([ID.collector], 800, 900);
  (input.allPlayers![6] as { items: unknown }).items = { error: "Unable to find player" };
  const snap = await run(input);
  assert.equal(snap.enemies.find((enemy) => enemy.champion === "Soraka")?.items.length, 0);
  assert.ok(snap.recommendations.length > 0);
});

test("Swiftplay uses Riot's Swiftplay prices and recipes (Data Dragon's 32xxxx copies); other games keep Summoner's Rift's", { skip }, async () => {
  const swift = await getItemCatalog("SWIFTPLAY");
  const frozen = 3110;
  assert.equal(catalog.byId.get(frozen)?.cost, 2500, "Summoner's Rift price");
  assert.equal(swift.byId.get(frozen)?.cost, 2700, "Swiftplay price");
  assert.deepEqual(swift.byId.get(3222)?.from, [3067, 1028, 3114], "Swiftplay Mikael's Blessing needs a Ruby Crystal too");
  assert.ok(swift.byId.get(1028)?.into?.includes(3222), "recipes rebuilt both ways");
  // A Swiftplay game: the card's cost for Frozen Heart with both components owned is Swiftplay's 800, not 600.
  const input = raw([3082, 3024], 700, 900);
  input.gameData!.gameMode = "SWIFTPLAY";
  input.allPlayers![0].championName = "Leona";
  const snap = await run(input);
  const card = [...snap.recommendations].find((rec) => rec.itemId === frozen);
  if (card) assert.equal(card.nextStep?.cost, 800);
});

test("a component's price counts the pieces already owned (Sheen with a Glowing Mote owned: 650, not 900)", { skip }, async () => {
  const { nextPurchaseToward } = await import("@/lib/live-game");
  const lich = catalog.byId.get(3100)!;
  const active = { ...(await run(raw([], 0, 600))).activePlayer, currentGold: 700 };
  const mote = 2022;
  const step = nextPurchaseToward(lich, { ...active, items: [{ id: mote, name: "Glowing Mote", count: 1, slot: 0, price: 250 } as never] }, catalog);
  assert.equal(step?.item, "Sheen");
  assert.equal(step?.cost, 650);
  assert.equal(step?.affordable, true);
});

test("item prices follow the game: Swiftplay by its mode or by its own item ids; normal games and the Practice Tool keep normal prices", { skip }, async () => {
  const game = (mode: string, items: number[] = []) => { const input = raw([], 700, 600); input.gameData!.gameMode = mode; (input.allPlayers![5] as { items: unknown }).items = items.map((id) => ({ itemID: id, displayName: "Frozen Heart", price: 800, count: 1 })); return run(input); };
  assert.equal((await game("SWIFTPLAY")).game.itemPrices, "swiftplay");
  assert.equal((await game("CLASSIC")).game.itemPrices, "normal");
  assert.equal((await game("PRACTICETOOL")).game.itemPrices, "normal");
  assert.equal((await game("SOMENEWNAME", [323110])).game.itemPrices, "swiftplay", "a Swiftplay item copy in the game means Swiftplay prices, whatever the mode is called");
  assert.equal((await getItemCatalog({ mode: "CLASSIC", itemPrices: "swiftplay" })).byId.get(3110)?.cost, 2700, "the AI help prices like the live screen");
});

// Game start for a jungler (Smite, JUNGLE) on the jungle top build above: Summoner's Rift starts with 500g at level 1,
// Swiftplay with 1400g at level 3. Lane opponent and allies as in raw(); the bot ally plays Caitlyn.
function junglerStart(mode: string, gold: number, items: It[] = [], time = 3, spell = "Smite") {
  const level = mode === "SWIFTPLAY" ? 3 : 1;
  const input = raw(items, gold, time, { level });
  input.gameData!.gameMode = mode;
  input.allPlayers = input.allPlayers!.map((p) => p.summonerName === "Me"
    ? { ...player("Me", "Warwick", "ORDER", "JUNGLE", items, { level }), summonerSpells: { summonerSpellOne: { displayName: spell }, summonerSpellTwo: { displayName: "Flash" } } }
    : p.summonerName === "A4" ? player("A4", "Caitlyn", "ORDER", "BOTTOM", [], { level }) : p);
  resetGameMemory();
  return normalizeLiveData(input, { soldItemIds: () => [] });
}
const pet = () => findItem(catalog, "Gustwalker Hatchling")!;

test("game start: a Swiftplay jungler (1400g) is told to buy the researched jungle companion, then pieces of the first item with the rest", { skip }, async () => {
  const snap = await junglerStart("SWIFTPLAY", 1400);
  const start = snap.recommendations[0];
  assert.ok(start?.starting, `no game-start card: ${snap.recommendations.map((rec) => rec.item).join(", ")}`);
  assert.equal(start.itemId, pet().id);
  assert.equal(start.starting[0].itemId, pet().id);
  const first = snap.buildPath.steps.find((step) => step.status === "next")!;
  const rest = start.starting.slice(1);
  assert.ok(rest.length > 0, "the gold left after the companion is not spent");
  for (const entry of rest) assert.ok(tree(first.itemId).has(entry.itemId) || entry.itemId === first.itemId, `${entry.item} is not part of ${first.item}`);
  assert.equal(start.cost, start.starting.reduce((sum, entry) => sum + entry.cost, 0));
  assert.ok(start.cost <= 1400 && start.cost > pet().cost, `start costs ${start.cost}g`);
  assert.ok(!start.starting.some((entry) => entry.item === "Health Potion"), "Swiftplay's start is the companion and the first item, not the 500g lane start");

  // Companion bought: the card is gone and the next card names the same piece the start card did.
  const after = await junglerStart("SWIFTPLAY", 1400 - pet().cost, [pet().id], 6);
  assert.ok(!after.recommendations.some((rec) => rec.starting), "start card still shown with the companion owned");
  assert.equal(after.recommendations[0]?.itemId, first.itemId);
  assert.equal(after.recommendations[0]?.nextStep?.itemId, rest[0].itemId, "the start card and the next card disagree on the first piece");

  // Something else bought first: the companion is still missing, so it still comes first.
  const early = await junglerStart("SWIFTPLAY", 1400 - 350, [ID.longSword], 8);
  assert.equal(early.recommendations[0]?.starting?.[0].itemId, pet().id);
  // No Smite (a laner on a jungle build) or past the start window: no companion card.
  assert.ok(!(await junglerStart("SWIFTPLAY", 1400, [], 3, "Ignite")).recommendations.some((rec) => rec.starting), "companion card without Smite");
  assert.ok(!(await junglerStart("SWIFTPLAY", 1400, [], 120)).recommendations.some((rec) => rec.starting), "companion card after the start window");
});

test("game start: a Summoner's Rift jungler (500g) gets the researched start, companion + Health Potion; a Swiftplay laner keeps the path's first buy", { skip }, async () => {
  const snap = await junglerStart("CLASSIC", 500);
  const start = snap.recommendations[0];
  assert.deepEqual(start?.starting?.map((entry) => entry.item), ["Gustwalker Hatchling", "Health Potion"]);
  assert.equal(start?.cost, pet().cost + (findItem(catalog, "Health Potion")?.cost || 0));
  // Anything in a slot ends Summoner's Rift's start card.
  assert.ok(!(await junglerStart("CLASSIC", 50, [pet().id], 6)).recommendations.some((rec) => rec.starting));
  // Swiftplay Caitlyn (no companion in her start): the build path's own first buy, no start card.
  resetGameMemory();
  const laner = await normalizeLiveData(raw([], 1400, 3, { level: 3 }), { soldItemIds: () => [] });
  assert.ok(!laner.recommendations.some((rec) => rec.starting));
  assert.equal(laner.recommendations[0]?.itemId, laner.buildPath.steps.find((step) => step.status === "next")?.itemId);
});

// ---------------------------------------------------------------------------------------------------------------
// Players in another form. Riot renames a player whose champion takes one (Viego possessing a body, with that body's items;
// Sylas under a stolen transformation; Neeko in disguise): two 2026-12 games flipped the build for it.

/** Several polls of one game, sharing what the engine remembers about it. */
async function polls(inputs: RawLiveData[], loadBrief: () => Promise<PlayerBrief | null> = async () => brief) {
  resetGameMemory();
  const snaps: LiveGameSnapshot[] = [];
  for (const input of inputs) snaps.push(await normalizeLiveData(input, { loadBrief, soldItemIds: () => [] }));
  return snaps;
}
const seat = (input: RawLiveData, champion: string) => input.allPlayers!.find((entry) => entry.championName === champion)!;
const itemsOf = (ids: number[]) => ids.map((id) => ({ itemID: id, displayName: name(id), price: catalog.byId.get(id)?.cost || 0, count: 1 }));

test("another form: the player shown as another champion for one poll keeps their own champion and build", { skip }, async () => {
  const held = [ID.hexoptics, ID.berserkers];
  const changed = raw(held, 700, 905);
  changed.allPlayers![0].championName = "Shyvana";
  const [before, during, after] = await polls([raw(held, 700, 900), changed, raw(held, 700, 910)]);
  assert.equal(during.activePlayer.champion, "Caitlyn");
  assert.equal(pathText(during), pathText(before));
  assert.equal(pathText(after), pathText(before));
  // Riot's sample is left as it was sent (the raw capture writes it).
  assert.equal(changed.allPlayers![0].championName, "Shyvana");
});

test("another form: a possessed body's items are not the enemy's own and leave no signal behind", { skip }, async () => {
  const magicResist = [4401]; // Force of Nature
  const at = (time: number, possessed: boolean) => {
    const input = raw([ID.hexoptics], 700, time);
    seat(input, "Aatrox").items = itemsOf(magicResist);
    const other = seat(input, "Zed");
    other.items = itemsOf(possessed ? magicResist : [3142]);
    if (possessed) other.championName = "Aatrox";
    return input;
  };
  const snaps = await polls([at(900, false), at(905, true), at(910, false)]);
  for (const snap of snaps) {
    assert.deepEqual(snap.enemies.map((enemy) => enemy.champion).sort(), ["Aatrox", "Jhin", "Kha'Zix", "Soraka", "Zed"]);
    assert.deepEqual(snap.enemies.find((enemy) => enemy.champion === "Zed")?.items.map((item) => item.id), [3142]);
    assert.notEqual(snap.enemyProfile?.mrStack.level, "heavy", "one MR stacker is not two");
  }
});

test("another form: a name that is no champion (Sight Ward) never replaces one, and joining mid-disguise recovers", { skip }, async () => {
  const at = (time: number, shown: string) => { const input = raw([ID.hexoptics], 700, time); seat(input, "Soraka").championName = shown; return input; };
  const [ward] = await polls([at(900, "Sight Ward"), at(905, "Soraka")]);
  assert.ok(ward.enemies.length === 5);
  const late = await polls([at(900, "Lux"), at(905, "Soraka"), at(910, "Soraka"), at(915, "Soraka"), at(920, "Lux")]);
  assert.ok(late.at(-1)!.enemies.some((enemy) => enemy.champion === "Soraka") && !late.at(-1)!.enemies.some((enemy) => enemy.champion === "Lux"));
});

test("an item list Riot could not answer keeps the last one it did: the build does not start over for a poll", { skip }, async () => {
  const held = [ID.hexoptics, ID.berserkers];
  const broken = raw(held, 700, 905);
  (broken.allPlayers![0] as { items: unknown }).items = { error: "Unable to find player" };
  const [before, during] = await polls([raw(held, 700, 900), broken]);
  assert.equal(pathText(during), pathText(before));
  // Other lists in the same broken form do not fail the poll.
  const odd = raw(held, 700, 910, { dead: true });
  (odd.events as { Events: unknown }).Events = { error: "Unable" };
  assert.ok((await run(odd)).deathMoment);
});

test("a pinned build survives a poll whose memory read hangs or fails", { skip }, async () => {
  const pinned: PlayerBrief = { ...brief, pinnedBuild: ["Kraken Slayer", "Infinity Edge"] };
  let poll = 0;
  const [first, failed, late] = await polls([raw([], 700, 900), raw([], 700, 905), raw([], 700, 910)],
    () => { poll += 1; return poll === 1 ? Promise.resolve(pinned) : poll === 2 ? Promise.reject(new Error("disk")) : new Promise(() => undefined); });
  assert.equal(first.buildPath.source, "pinned");
  assert.equal(pathText(failed), pathText(first));
  assert.equal(pathText(late), pathText(first));
});

// ---------------------------------------------------------------------------------------------------------------
// One shopping rule for the buy card and the death screen (nextPurchase).

const ALTERNATOR = 3145, TOME = 1052, ROD = 1058, SHADOWFLAME = 4645, RUBY = 1028, MOTE = 2022, ROCKETBELT = 3152, KINDLEGEM = 3067;
const shopFor = (target: number, items: number[], gold: number) => nextPurchaseToward(catalog.byId.get(target)!,
  { items: items.map((id) => ({ id, name: name(id), count: 1, price: 0, description: "" })), currentGold: gold } as unknown as LiveGameSnapshot["activePlayer"], catalog)!;

test("next step: gold for the whole item buys the item, not one of its pieces", { skip }, () => {
  const step = shopFor(SHADOWFLAME, [], 5000);
  assert.deepEqual([step.itemId, step.cost, step.affordable], [SHADOWFLAME, catalog.byId.get(SHADOWFLAME)!.cost, true]);
});

test("next step: with a full inventory a piece that uses up a held one is still bought (Alternator over an Amplifying Tome)", { skip }, () => {
  const full = [3157, 6653, 2503, 3020, 3165, TOME];
  const step = shopFor(SHADOWFLAME, full, 783);
  assert.deepEqual([step.itemId, step.affordable], [ALTERNATOR, true]);
  assert.equal(step.cost, catalog.byId.get(ALTERNATOR)!.cost - catalog.byId.get(TOME)!.cost);
  // A piece that needs a slot of its own is not offered: save for the whole item.
  assert.equal(shopFor(SHADOWFLAME, [...full.slice(0, 5), ALTERNATOR], 1500).itemId, SHADOWFLAME);
  assert.ok(!catalog.byId.get(ROD) || shopFor(SHADOWFLAME, [...full.slice(0, 5), ALTERNATOR], 1500).affordable === false);
});

test("next step: priced as the shop does it, every held piece used (Kindlegem from a Ruby Crystal and a Glowing Mote)", { skip }, () => {
  if (!catalog.byId.get(ROCKETBELT)?.from?.includes(KINDLEGEM)) return; // recipe changed on this patch
  const gem = catalog.byId.get(KINDLEGEM)!;
  const step = shopFor(ROCKETBELT, [ALTERNATOR, RUBY, MOTE], 193);
  assert.deepEqual([step.itemId, step.cost, step.affordable], [KINDLEGEM, gem.cost - catalog.byId.get(RUBY)!.cost - catalog.byId.get(MOTE)!.cost, true]);
});

test("one shop: dead or alive, the first thing to buy is the same", { skip }, async () => {
  for (const [items, gold] of [[[], 1438], [[ID.longSword], 900], [[ID.hexoptics, ID.boots], 2600], [[ID.hexoptics, ID.berserkers, ID.collector, ID.ldr, ID.rfc, 1018], 1500], [[ID.hexoptics], 200]] as Array<[number[], number]>) {
    const alive = await run(raw(items, gold, 900));
    const dead = await run(raw(items, gold, 900, { dead: true }));
    const next = alive.recommendations[0]?.nextStep;
    assert.equal(dead.recommendations[0]?.itemId, alive.recommendations[0]?.itemId);
    if (next?.affordable) assert.deepEqual([dead.deathMoment!.buyNow[0]?.itemId, dead.deathMoment!.buyNow[0]?.cost], [next.itemId, next.cost]);
    else assert.ok(!dead.deathMoment!.buyNow.some((buy) => buy.forItem === alive.recommendations[0]?.item), "nothing toward an item the card says to save for");
  }
});

test("changed items count as what they came from: a used Seeker's Armguard, the player's own Muramana", { skip }, async () => {
  assert.ok(!catalog.byId.has(2421), "Shattered Armguard is not for sale");
  const input = raw([ID.hexoptics], 900, 900);
  input.allPlayers![0].items!.push({ itemID: 2421, displayName: "Shattered Armguard", price: 1600, count: 1 }, { itemID: 3042, displayName: "Muramana", price: 2900, count: 1 });
  seat(input, "Zed").items = [{ itemID: 3042, displayName: "Muramana", price: 2900, count: 1 }];
  const snap = await run(input);
  const mine = snap.activePlayer.items.map((item) => item.id);
  assert.ok(mine.includes(2420) && mine.includes(3004), mine.join());
  assert.ok(!allRecs(snap).some((rec) => rec.itemId === 3004), "Manamune is not bought again");
  assert.equal(snap.enemies.find((enemy) => enemy.champion === "Zed")?.items[0].id, 3042, "an enemy's keeps its own (bigger) stats");
  const zhonya = catalog.byId.get(3157)!;
  assert.equal(shopFor(3157, [2420, ROD], 5000).cost, zhonya.baseCost);
});

test("swap: a jungle companion or a support quest item is never the thing to sell", { skip }, async () => {
  for (const kept of [1101, 3869]) {
    const snap = await run(raw([ID.hexoptics, ID.collector, ID.berserkers, ID.ldr, ID.ie, kept], 4000, 1900));
    for (const rec of allRecs(snap)) {
      assert.notEqual(rec.swapPlan?.sellItemId, kept, `${rec.item}: sell ${name(kept)}`);
      assert.ok(!rec.trigger.includes(`sell ${name(kept)}`), rec.trigger);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Buying what the card says never changes the build (scripts/check.ts plays every researched build this way too).

test("following the card: the path only gets shorter, with research and on the class defaults", { skip }, async () => {
  for (const champion of ["Caitlyn", "Ornn", "Lux", "Zed", "Sylas"]) {
    resetGameMemory();
    const seen: string[] = [];
    let held: number[] = [];
    let gold = 1400;
    let ahead: string[] = [];
    let threats = "";
    for (let step = 0; step < 60; step++) {
      const input = raw([], gold, 100 + step * 15);
      const me = input.allPlayers![0];
      me.championName = champion;
      const prices = await getItemCatalog("SWIFTPLAY");
      me.items = held.map((id) => ({ itemID: id, displayName: name(id), price: prices.byId.get(id)!.cost, count: 1 }));
      const snap = await normalizeLiveData(input, { soldItemIds: () => [] });
      const now = snap.buildPath.steps.filter((entry) => entry.status !== "owned").map((entry) => entry.item);
      const levels = JSON.stringify(Object.values(snap.enemyProfile || {}).map((signal) => (signal as { level?: string })?.level));
      if (levels === threats) {
        const expected: string[] = ahead.filter((item) => item !== seen.at(-1));
        assert.deepEqual(now.slice(0, expected.length), expected, `${champion}: after ${seen.join(" > ")}`);
      }
      [ahead, threats] = [now, levels];
      const next = snap.recommendations[0]?.nextStep;
      if (!next) break;
      gold = Math.max(gold, next.cost) - next.cost;
      const use = (id: number) => { for (const child of prices.byId.get(id)?.from || []) { const at = held.indexOf(child); if (at >= 0) held = held.filter((_, index) => index !== at); else use(child); } };
      use(next.itemId);
      held.push(next.itemId);
      seen.push(next.item);
      assert.ok(held.length <= 6, `${champion}: overfilled by ${next.item}`);
    }
    assert.ok(held.length === 6, `${champion}: stopped at ${held.map(name).join(", ")}`);
  }
});

test("heavy healing on a mage: the path's step is the finished item, and its first piece does not remove it", { skip }, async () => {
  const mage = (items: number[]) => { const input = raw(items, 500, 900); input.allPlayers![0].championName = "Sylas"; return input; };
  const [before, after] = await polls([mage([ROCKETBELT, 3020]), mage([ROCKETBELT, 3020, 3916])]);
  assert.equal(before.enemyProfile?.healing.level, "heavy", "fixture premise: Soraka and Aatrox");
  for (const snap of [before, after]) {
    const steps = snap.buildPath.steps.filter((step) => step.status !== "owned").map((step) => step.item);
    assert.ok(steps.includes("Morellonomicon") && !steps.includes("Oblivion Orb"), pathText(snap));
  }
  // Finished: Grievous Wounds does not stack, so no second anti-heal item.
  const done = await run(mage([ROCKETBELT, 3020, 3165]));
  assert.ok(!done.recommendations.some((rec) => /healing/i.test(rec.reason) && /Deviation|Counter-buy/.test(rec.reason)), done.recommendations.map((rec) => rec.reason).join("\n"));
});

test("meta: Banshee's Veil answers magic burst, not burst that is all physical (Zed)", { skip }, async () => {
  const before = [...researchedBuilds()];
  const slot = (id: string, item: string, kind: "core" | "flex" | "situational", when?: "situational") => ({ id, label: id, kind, options: [{ item: "Rabadon's Deathcap" }, { item, ...(when ? { when, condition: "vs burst" } : {}) }].slice(when ? 0 : 1) });
  registerResearchedBuilds([{
    champion: "Viktor", role: "MIDDLE", patch: "1.1", verified: "2026-12-22", sample: "test", sources: [], cores: [], offMeta: [], routes: [], origin: "researched", researchedOn: catalog.version, researchedAt: "2026-12-22T00:00:00.000Z",
    slots: [slot("a", "Luden's Echo", "core"), slot("b", "Shadowflame", "core"), slot("c", "Liandry's Torment", "core"), slot("d", "Banshee's Veil", "situational", "situational")],
  }]);
  try {
    const path = async (champion: string, items: string[]) => {
      const input = raw([], 500, 900, { level: 13 });
      input.allPlayers![0] = player("Me", "Viktor", "ORDER", "MIDDLE", [], { level: 13 });
      input.allPlayers = input.allPlayers!.map((p) => p.riotId === "E3#EUW" ? player("E3", champion, "CHAOS", "MIDDLE", items.map((item) => findItem(catalog, item)!.id), { k: 9, d: 1, level: 16 })
        : p.team === "CHAOS" ? player(p.riotId!.split("#")[0], "Soraka", "CHAOS", p.position!) : p);
      const snap = await run(input);
      assert.equal(snap.enemyProfile?.burstThreat.level, "heavy", champion);
      return unownedSteps(snap);
    };
    assert.ok(!(await path("Zed", ["Youmuu's Ghostblade", "Edge of Night", "Serylda's Grudge"])).includes("Banshee's Veil"));
    assert.ok((await path("LeBlanc", ["Luden's Echo", "Shadowflame", "Rabadon's Deathcap"])).includes("Banshee's Veil"));
  } finally { registerResearchedBuilds(before); }
});
