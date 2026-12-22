// The live screen's verdicts, "do this now" line and alerts (lib/live-coach.ts, lib/live-alerts.ts), on synthetic snapshots.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/live-verdicts.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveAlerts } from "@/lib/live-alerts";
import { coachVerdicts, nowCall, trackCoach, type CoachTrack } from "@/lib/live-coach";
import type { LiveGameSnapshot } from "@/lib/types";

type Options = { gold?: number; items?: string[]; position?: string; cs?: number; level?: number; deaths?: number; enemy?: Record<string, unknown>; step?: { item: string; cost: number } | null; issues?: unknown[]; steps?: unknown[]; mode?: string };

function at(time: number, options: Options = {}) {
  const position = options.position ?? "BOTTOM";
  const enemy = { champion: "Trundle", riotId: "E#1", name: "E", position, roles: ["Fighter"], level: 9, cs: 50, kills: 0, deaths: 0, assists: 0, items: [], threat: "high", threatScore: 5, ...options.enemy };
  const step = options.step === undefined ? { item: "Chain Vest", cost: 800 } : options.step;
  return {
    gameId: "g", game: { mode: options.mode ?? "SWIFTPLAY", modeLabel: "", time },
    activePlayer: { champion: "Skarner", position, isDead: false, currentGold: options.gold ?? 0, items: (options.items ?? []).map((name) => ({ id: 1, name, count: 1, price: 0 })), cs: options.cs ?? 50, level: options.level ?? 9, kills: 0, deaths: options.deaths ?? 1, assists: 0, wardScore: 10 },
    allies: [], enemies: [enemy], laneOpponent: enemy, matchup: { basis: "riot-position", note: "" }, deathSources: [], deathMoment: null, objectives: [], dragonState: null, gameResult: null,
    recommendations: [{ itemId: 9, item: "Unending Despair", cost: 2800, priority: "primary", nextStep: step ? { itemId: 8, ...step, affordable: (options.gold ?? 0) >= step.cost } : null }],
    buildPath: { steps: options.steps ?? [] }, playerBrief: { issues: options.issues ?? [], killerNotes: [], focus: null },
  } as unknown as LiveGameSnapshot;
}
function play(...snapshots: LiveGameSnapshot[]) {
  let track: CoachTrack | null = null;
  for (const snap of snapshots) track = trackCoach(track, snap);
  return coachVerdicts(null, snapshots.at(-1)!, track);
}
const ids = (list: Array<{ id: string }>) => list.map((entry) => entry.id);

test("\"Back now\" waits for gold worth a recall, and stops while you are shopping", () => {
  assert.ok(ids(play(at(300, { gold: 1200 }), at(400, { gold: 1500 })).fix).includes("gold-unspent"));
  // A real case: 90s with the price of a 300g component is not a reason to recall.
  assert.ok(!ids(play(at(300, { gold: 400, step: { item: "Cloth Armor", cost: 300 } }), at(400, { gold: 543, step: { item: "Cloth Armor", cost: 300 } })).fix).includes("gold-unspent"));
  // Finishing the item is worth less gold.
  const finish = { ...at(300, { gold: 700 }).recommendations[0], cost: 600, nextStep: null };
  const finishing = (time: number) => ({ ...at(time, { gold: 700 }), recommendations: [finish] }) as LiveGameSnapshot;
  assert.ok(ids(play(finishing(300), finishing(400)).fix).includes("gold-unspent"));
  // Bought Plated Steelcaps this moment with 2,000g left.
  assert.ok(!ids(play(at(300, { gold: 2000 }), at(400, { gold: 2300 }), at(402, { gold: 1200, items: ["Plated Steelcaps"] })).fix).includes("gold-unspent"));
});

test("advice fits the role: a jungler is never told about waves, lanes or their support", () => {
  const early = [{ id: "early-deaths", label: "", detail: "", evidence: "", severity: "high" }];
  const jungle = play(at(500, { position: "JUNGLE", cs: 20, deaths: 2, issues: early }));
  assert.match(jungle.fix.map((entry) => entry.detail).join(" "), /gank/);
  const now = (time: number, gold: number) => nowCall(at(time, { position: "JUNGLE", gold })).text;
  const text = [...jungle.fix.map((entry) => entry.detail), now(300, 900), now(300, 0)].join(" ");
  assert.doesNotMatch(text, /wave|support|last-hit/i);
  assert.match(nowCall(at(300, { gold: 900 })).text, /safe wave/, "a laner still hears about waves");
  assert.equal(now(4, 900), "Buy Chain Vest before you leave base");
  assert.ok(!ids(play(at(500, { position: "UTILITY", cs: 0 })).fix).includes("cs-behind"), "supports leave the farm");
});

test("\"faster than usual\" is about a finished item, and only against the same kind of game", () => {
  const steps = [{ itemId: 1, item: "Plated Steelcaps", cost: 1200, status: "owned" }, { itemId: 2, item: "Heartsteel", cost: 3000, status: "later" }];
  const issues = [{ id: "slow-first-item", label: "", detail: "", evidence: "First completed item at 12:00 on average over 5 Swiftplay games; fastest 10:00.", severity: "high" }];
  const good = (items: string[], mode: string) => ids(play(at(300, { steps, issues, mode }), at(303, { steps, issues, mode, items })).good);
  assert.ok(!good(["Plated Steelcaps"], "SWIFTPLAY").includes("item-fast"), "boots are not the first item");
  assert.ok(good(["Heartsteel"], "SWIFTPLAY").includes("item-fast"));
  assert.ok(!good(["Heartsteel"], "CLASSIC").includes("item-fast"));
});

test("an enemy reaching 11 two levels after you is not a spike to respect; a first ultimate still is", () => {
  const spike = (from: number, to: number, mine: number) => deriveAlerts(at(600, { level: mine, enemy: { level: from } }), at(603, { level: mine, enemy: { level: to } })).find((alert) => alert.kind === "enemy-level")?.priority;
  assert.equal(spike(10, 11, 13), "normal");
  assert.equal(spike(10, 11, 12), "high");
  assert.equal(spike(5, 6, 9), "high");
});
