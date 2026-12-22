// Replay invariant suite. Run from the project folder:
//   node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings scripts/check.ts [name...] [--verbose] [--jobs=N]
// `name` = only games whose name contains it (20261206-211856). Games are split over up to 4 processes (--jobs=1: one);
// each game starts from an empty per-game memory, so its result does not depend on the split or on the games before it.
// Replays every raw capture (<memory>/raw/*.jsonl) and every recorded game (<memory>/games/*.json) through
// normalizeLiveData (with the real getPlayerBrief, and again with no brief), and checks engine invariants on every sample.
// Then plays every researched build (and one champion per class without research) as a player who buys exactly what the
// card says ("follow" games), against the enemy teams of three captures.
// Exit code 1 when any invariant fails; 0 when all pass or when Data Dragon is unreachable (skipped).
import { fork } from "node:child_process";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { configureItemGroups, conflict, ensureItemGroups, groupsOf, itemGroupsStatus } from "@/lib/item-groups";
import { findItem, getItemCatalog, isSpectating, isUpgradedBoots as isEngineBoots, itemFitsScaling, itemRecipe, normalizeLiveData, resetGameMemory, type ItemCatalog } from "@/lib/live-game";
import { loadChampionIndex } from "@/lib/champion-data";
import { memoryRoot } from "@/lib/memory-store";
import { ensureResearchLoaded } from "@/lib/build-research";
import { ensureRouteChoicesLoaded, resetRouteMemory } from "@/lib/build-routes";
import { counterSignalFor, signalHeavy } from "@/lib/enemy-stats";
import { buildClass, championTraits, configureChampionTraits, ensureChampionTraits } from "@/lib/champion-traits";
import { clearHistory } from "@/lib/live-history";
import { isMetaItem, metaBuildFor, META_ROLES, researchedBuilds } from "@/lib/meta-builds";
import { getPlayerBrief } from "@/lib/player-profile";
import type { LiveGameSnapshot, PlayerBrief } from "@/lib/types";

import { isCompletedId, loadRawGames, loadRecords, recordGame, type ReplayGame, type ReplaySample } from "./replay-data";

const verbose = process.argv.includes("--verbose");
const filters = process.argv.slice(2).filter((arg) => !arg.startsWith("--"));
/** Set in a worker process: it replays the games the parent names and reports each one back. */
const isWorker = process.argv.includes("--worker");
const jobs = Math.max(1, Math.min(4, Number(/^--jobs=(\d+)$/.exec(process.argv.find((arg) => arg.startsWith("--jobs=")) || "")?.[1]) || os.cpus().length - 1));
const key = (value = "") => value.toLowerCase().replace(/[^a-z0-9]/g, "");
const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const CONTROL_WARD = 2055;
const TRINKETS = new Set([3340, 3363, 3364]);

type Failure = { game: string; time: number; note: string; detail: string };
const stats = new Map<string, { pass: number; fail: Failure[] }>();
const INVARIANTS: Record<string, string> = {
  rec0_not_owned: "recommendations[0] is not an item already owned",
  rec0_next_step_not_owned: "recommendations[0].nextStep is not a component already owned in enough copies",
  rec0_is_path_next: "recommendations[0] is the buildPath 'next' step",
  path_next_not_owned: "buildPath 'next'/'later' steps are not owned (any upgraded boots satisfy a boots step)",
  death_buy_not_owned: "deathMoment.buyNow never re-buys an owned completed item / surplus component",
  no_avoid_items: "no avoided item in recommendations, nextStep, buildPath next/later, buyNow",
  no_sold_rebuy: "a completed item sold this game is never recommended or put back on the path",
  swap_no_sell_rebuy: "swapPlan.sellItem is owned, a known catalog item worth gold, not named on the path, not in the target's recipe tree, not an owned path step, not in an un-owned path step's tree",
  swap_gold_math: "swapPlan gold fields are consistent (availableGoldAfterSale, affordable, goldNeeded, goldAfter)",
  death_moment_presence: "deathMoment is non-null exactly while the active player is dead",
  death_buy_within_gold: "sum(deathMoment.buyNow.cost) <= gold",
  death_first_is_next: "the death screen's first buy is the buy card's next step whenever that is affordable, and nothing toward it is bought when it is not",
  next_step_shop: "recommendations[0].nextStep costs what the shop charges with the owned pieces, fits a slot, and `affordable` matches the gold",
  path_steps_finished: "the path never names an item twice, and every un-owned step is a finished item or boots (pinned/imported lists aside)",
  follow_keeps_path: "a player who buys exactly what the card says never sees the rest of the path change, and can finish it",
  death_goals_consistent: "goals: costNow <= cost, spendNow <= costNow, remainingAfter = max(0, costNow - spendNow) >= 0",
  death_goals_on_path: "every deathMoment goal is an un-owned buildPath step, the boots checkpoint or recommendations[0] (one build on the death screen and alive)",
  path_no_flip: "the un-owned buildPath never changes back to the arrangement it had two changes ago (threat estimates wobbling across a threshold)",
  objectives_sane: "objective countdowns never negative; nextSpawnAt only on respawning/not-spawned",
  objectives_ruleset: "Swiftplay: Baron 12:00 / Elder 15:00, no grubs/herald/atakhan; SR: no atakhan",
  names_resolve: "every item name in buildPath/recommendations/mobility/buyNow/goals resolves via findItem to the same name",
  boots_early: "no upgraded boots after the first completed item => upgraded boots within the first 2 un-owned path steps",
  meta_conditional_heavy: "top-build path: an un-owned conditional option (Mortal Reminder, Gluttonous Greaves…) is on the path only when its enemy signal is heavy",
  meta_no_offmeta: "any champion with a top build and no pinned/imported build: the path follows it and never holds an un-owned item the build lists as off-meta",
  no_group_conflict: "no recommendation/nextStep/path next-or-later step/buyNow/boots card overflows an exclusive item group with owned items; the path never holds two items of a max-1 group",
  item_fits_scaling: "no recommendation or un-owned path step names an item that does not fit the champion's scaling (AP item on an AD champion…) unless pinned or preferred",
  heavy_counter_visible: "a heavy armor/MR signal with a fitting, unlocked counter item (snapshot.counterPicks) puts that item in the top 3 cards, with a buy, a swap plan or a sell/finish-first line",
};
for (const name of Object.keys(INVARIANTS)) stats.set(name, { pass: 0, fail: [] });
/** Per replay game: the un-owned path arrangements in the order they appeared (path_no_flip). */
const pathHistory = new Map<string, Array<{ arrangement: string; inventory: string }>>();

function check(name: string, ok: boolean, game: string, sample: ReplaySample, detail: () => string) {
  const entry = stats.get(name)!;
  if (ok) entry.pass += 1;
  else entry.fail.push({ game, time: sample.time, note: sample.note, detail: detail() });
}

/** How many copies of `id` the fully expanded recipe of `root` uses. */
function treeCount(catalog: ItemCatalog, rootId: number, id: number, depth = 0): number {
  let count = 0;
  for (const child of catalog.byId.get(rootId)?.from || []) {
    if (child === id) count += 1;
    else if (depth < 4) count += treeCount(catalog, child, id, depth + 1);
  }
  return count;
}
/** The shop's price for `id` with these items held (every held recipe piece is used once), and how many pieces it uses. */
function shopPrice(catalog: ItemCatalog, id: number, owned: Map<number, number>) {
  const pool = new Map(owned);
  let used = 0;
  const price = (piece: number, top: boolean): number => {
    if (!top && (pool.get(piece) || 0) > 0) { pool.set(piece, pool.get(piece)! - 1); used += 1; return 0; }
    const item = catalog.byId.get(piece)!;
    const from = (item.from || []).filter((child) => catalog.byId.has(child));
    return from.length ? item.cost - from.reduce((sum, child) => sum + catalog.byId.get(child)!.cost, 0) + from.reduce((sum, child) => sum + price(child, false), 0) : item.cost;
  };
  return { cost: price(id, true), used };
}
function tree(catalog: ItemCatalog, rootId: number, out = new Set<number>(), depth = 0) {
  for (const child of catalog.byId.get(rootId)?.from || []) {
    out.add(child);
    if (depth < 4) tree(catalog, child, out, depth + 1);
  }
  return out;
}
// Same rule as the engine: tier-3 boots (Gunmetal Greaves…) have no "Boots" tag in Data Dragon.
const isUpgradedBoots = (catalog: ItemCatalog, id: number) => { const item = catalog.byId.get(id); return Boolean(item && isEngineBoots(item)); };

/** `prices` = the catalog with the prices this game uses (Swiftplay has its own). */
function checkSample(game: ReplayGame, sample: ReplaySample, snap: LiveGameSnapshot, catalog: ItemCatalog, prices: ItemCatalog) {
  const g = game.name;
  const c = (name: string, ok: boolean, detail: () => string) => check(name, ok, g, sample, detail);
  const items = snap.activePlayer.items;
  const owned = new Map<number, number>();
  for (const item of items) owned.set(item.id, (owned.get(item.id) || 0) + Math.max(1, item.count));
  const ownedNames = items.map((item) => item.name).join(", ") || "(empty)";
  const hasBoots = items.some((item) => isUpgradedBoots(catalog, item.id));
  const brief: PlayerBrief | null = snap.playerBrief;
  const avoid = new Set((brief?.avoidItems || []).map(key));
  const pinned = new Set((brief?.pinnedBuild || []).map(key));
  const sold = new Set(sample.sold.filter((id) => isCompletedId(catalog, id) && !owned.has(id)));
  const steps = snap.buildPath.steps;
  const unowned = steps.filter((step) => step.status !== "owned");
  const recs = [...snap.recommendations, ...(snap.mobilityRecommendation ? [snap.mobilityRecommendation] : [])];
  const r0 = snap.recommendations[0];
  const pathText = () => steps.map((step) => `${step.item}(${step.status[0]})`).join(" > ");

  // --- ownership ---
  if (r0) c("rec0_not_owned", r0.itemId === CONTROL_WARD || !owned.has(r0.itemId), () => `rec0 ${r0.item} is owned; inv=[${ownedNames}]`);
  if (r0?.nextStep && r0.nextStep.itemId !== r0.itemId) {
    const next = r0.nextStep;
    const need = treeCount(catalog, r0.itemId, next.itemId);
    c("rec0_next_step_not_owned", (owned.get(next.itemId) || 0) < Math.max(1, need),
      () => `rec0 ${r0.item} nextStep ${next.item}: own ${owned.get(next.itemId) || 0}, recipe needs ${need}; inv=[${ownedNames}]`);
  }
  if (r0?.nextStep) {
    const next = r0.nextStep;
    const shop = shopPrice(prices, next.itemId, owned);
    const taken = items.filter((item) => !TRINKETS.has(item.id) && !item.bootsSlot).length;
    const gold = Math.floor(snap.activePlayer.currentGold);
    c("next_step_shop", next.cost === shop.cost && next.affordable === (gold >= next.cost) && (!next.affordable || taken + 1 - shop.used <= 6),
      () => `${next.item} for ${r0.item}: card ${next.cost}g (affordable=${next.affordable}), shop ${shop.cost}g, ${taken + 1 - shop.used} slots after it, gold ${gold}; inv=[${ownedNames}]`);
  }
  if (snap.buildPath.source !== "pinned" && snap.buildPath.source !== "imported") {
    const loose = unowned.filter((step) => !isCompletedId(catalog, step.itemId) && !isUpgradedBoots(catalog, step.itemId));
    c("path_steps_finished", !loose.length && new Set(steps.map((step) => step.itemId)).size === steps.length, () => `path=${pathText()}`);
  }
  const pathNext = steps.find((step) => step.status === "next");
  // The game-start buy (Doran's + potion) comes before the path.
  if (r0 && pathNext && !r0.starting) c("rec0_is_path_next", r0.itemId === pathNext.itemId, () => `rec0=${r0.item} (${r0.action}) but path next=${pathNext.item}; path=${pathText()}; inv=[${ownedNames}]`);
  for (const step of unowned) {
    const isOwned = owned.has(step.itemId) || (hasBoots && isUpgradedBoots(catalog, step.itemId));
    c("path_next_not_owned", !isOwned, () => `step ${step.item} marked ${step.status} but owned; path=${pathText()}`);
  }

  // --- one build ---
  for (const goal of snap.deathMoment?.goals || []) {
    // The buy card's item counts too: past a fully owned path, both screens name the same extra item.
    const onPath = unowned.some((step) => step.itemId === goal.itemId) || isUpgradedBoots(catalog, goal.itemId) || goal.itemId === r0?.itemId;
    c("death_goals_on_path", onPath, () => `death goal ${goal.item} is not an un-owned path step; path=${pathText()}`);
  }
  const arrangement = unowned.filter((step) => step.status !== "skipped").map((step) => step.item).join(" > ");
  // The with-memory and no-brief runs of a sample build different paths: one history each.
  const track = `${g}${sample.note.endsWith("no-brief") ? " no-brief" : ""}`;
  const seen = pathHistory.get(track) || [];
  const inventory = [...owned.keys()].sort((a, b) => a - b).join(",");
  const last = seen.at(-1);
  if (last?.arrangement !== arrangement) {
    // Buying the counter the path had added brings the old arrangement back legitimately: only a return with the
    // inventory unchanged since the last change is a flip.
    const flip = seen.length >= 2 && seen.at(-2)!.arrangement === arrangement && last!.inventory === inventory;
    c("path_no_flip", !flip, () => `path went back to ${arrangement} (was ${last?.arrangement}); inv=[${ownedNames}]`);
    seen.push({ arrangement, inventory });
    pathHistory.set(track, seen);
  }

  // --- avoid / sold ---
  const named: Array<[string, string]> = [
    ...recs.map((rec) => [rec.item, "recommendation"] as [string, string]),
    ...(r0?.nextStep ? [[r0.nextStep.item, "rec0.nextStep"] as [string, string]] : []),
    ...unowned.filter((step) => !pinned.has(key(step.item))).map((step) => [step.item, `path ${step.status}`] as [string, string]),
    ...(snap.deathMoment?.buyNow || []).map((buy) => [buy.item, "buyNow"] as [string, string]),
  ];
  for (const [name, where] of named) c("no_avoid_items", !avoid.has(key(name)), () => `${where} ${name} is in avoidItems [${brief?.avoidItems.join(", ")}]`);
  if (sold.size) {
    for (const rec of recs) c("no_sold_rebuy", !sold.has(rec.itemId), () => `recommendation ${rec.item} was sold earlier this game`);
    for (const step of unowned) c("no_sold_rebuy", !sold.has(step.itemId), () => `path step ${step.item} (${step.status}) was sold earlier this game`);
  }

  // --- swaps ---
  const ownedPathIds = new Set(steps.filter((step) => step.status === "owned").map((step) => step.itemId));
  const unownedTrees = new Set<number>();
  for (const step of unowned) { unownedTrees.add(step.itemId); tree(catalog, step.itemId, unownedTrees); }
  for (const rec of recs) {
    const swap = rec.swapPlan;
    if (!swap) continue;
    const targetTree = tree(catalog, rec.itemId);
    const why = !owned.has(swap.sellItemId) ? "is not owned"
      : swap.sellItemId === rec.itemId ? "is the target itself"
      // A mode-copy id (Swiftplay Thornmail 323075) the catalog does not know reads as 0g and slips past every id check.
      : !catalog.byId.has(swap.sellItemId) || swap.sellValue <= 0 ? "is not a known catalog item (0g sale)"
      : snap.buildPath.steps.some((step) => step.status !== "skipped" && step.item === swap.sellItem) ? "has the same name as a build-path step"
      : targetTree.has(swap.sellItemId) ? `is in ${rec.item}'s recipe tree`
      : ownedPathIds.has(swap.sellItemId) ? "is an owned build-path step"
      : unownedTrees.has(swap.sellItemId) ? "is a recipe piece of an un-owned path step"
      : null;
    c("swap_no_sell_rebuy", !why, () => `swap for ${rec.item}: sell ${swap.sellItem} ${why}; path=${pathText()}; inv=[${ownedNames}]`);
    const gold = Math.floor(snap.activePlayer.currentGold);
    const after = gold + swap.sellValue;
    const ok = swap.availableGoldAfterSale === after && swap.affordable === (after >= swap.buyCost)
      && swap.goldNeeded === Math.max(0, swap.buyCost - after) && swap.goldAfter === (swap.affordable ? after - swap.buyCost : 0) && swap.buyCost === rec.cost;
    c("swap_gold_math", ok, () => `swap for ${rec.item}: gold=${gold} ${JSON.stringify(swap)}`);
  }

  // --- death moment ---
  const dead = snap.activePlayer.isDead;
  c("death_moment_presence", Boolean(snap.deathMoment) === dead, () => `isDead=${dead} deathMoment=${snap.deathMoment ? "set" : "null"}`);
  const moment = snap.deathMoment;
  if (moment && r0?.nextStep && r0.action === "buy") {
    const next = r0.nextStep;
    const toward = moment.buyNow.filter((buy) => buy.itemId === r0.itemId || buy.forItem === r0.item);
    c("death_first_is_next", next.affordable ? moment.buyNow[0]?.itemId === next.itemId : !toward.length,
      () => `card ${next.item} ${next.cost}g (affordable=${next.affordable}) but the death screen buys ${moment.buyNow.map((buy) => `${buy.item} ${buy.cost}`).join(", ") || "nothing"}; inv=[${ownedNames}]`);
  }
  if (moment) {
    const total = moment.buyNow.reduce((sum, buy) => sum + buy.cost, 0);
    c("death_buy_within_gold", total <= moment.goldNow, () => `buyNow total ${total}g > gold ${moment.goldNow}g: ${moment.buyNow.map((b) => `${b.item} ${b.cost}`).join(", ")}`);
    // Walk the shopping list in order like the shop does: buying an item uses up owned components in its recipe
    // (Infinity Edge consumes the held Cloak, so a Cloak bought afterwards for LDR is a real need, not a duplicate).
    // A component bought this trip belongs to its goal: a Dagger for Berserker's Greaves does not cover the Dagger
    // Guinsoo's Rageblade needs.
    const stock = new Map(owned);
    const boughtFor = new Map<string, number>();
    const take = <K,>(pool: Map<K, number>, id: K) => {
      const count = pool.get(id) || 0;
      if (count > 0) pool.set(id, count - 1);
      return count > 0;
    };
    const consume = (id: number, goal: string, depth = 0) => {
      for (const child of catalog.byId.get(id)?.from || []) {
        if (!take(boughtFor, `${goal}:${child}`) && !take(stock, child) && depth < 3) consume(child, goal, depth + 1);
      }
    };
    for (const buy of moment.buyNow) {
      if (buy.itemId === CONTROL_WARD) continue;
      const goal = buy.forItem || buy.item;
      const have = (stock.get(buy.itemId) || 0) + (boughtFor.get(`${goal}:${buy.itemId}`) || 0);
      consume(buy.itemId, goal);
      if (buy.forItem) boughtFor.set(`${goal}:${buy.itemId}`, (boughtFor.get(`${goal}:${buy.itemId}`) || 0) + 1);
      else stock.set(buy.itemId, (stock.get(buy.itemId) || 0) + 1);
      const forItem = buy.forItem ? findItem(catalog, buy.forItem) : null;
      const need = forItem ? treeCount(catalog, forItem.id, buy.itemId) : 1;
      const bootsDup = isUpgradedBoots(catalog, buy.itemId) && hasBoots;
      c("death_buy_not_owned", !bootsDup && have < Math.max(1, need),
        () => `buyNow ${buy.item}${buy.forItem ? ` (for ${buy.forItem}, needs ${need})` : ""}: already have ${have}; inv=[${ownedNames}]; buyNow=${moment.buyNow.map((b) => b.item).join(", ")}`);
    }
    for (const goal of moment.goals) {
      const ok = goal.costNow <= goal.cost && goal.spendNow <= goal.costNow && goal.remainingAfter >= 0 && goal.remainingAfter === Math.max(0, goal.costNow - goal.spendNow);
      c("death_goals_consistent", ok, () => `goal ${goal.item}: cost=${goal.cost} costNow=${goal.costNow} spendNow=${goal.spendNow} remainingAfter=${goal.remainingAfter}; buyNow=${moment.buyNow.map((b) => `${b.item} ${b.cost}${b.forItem ? `>${b.forItem}` : ""}`).join(", ")}; inv=[${ownedNames}]`);
    }
  }

  // --- objectives ---
  const time = snap.game.time;
  for (const objective of snap.objectives) {
    const waiting = objective.status === "respawning" || objective.status === "not-spawned";
    const ok = waiting ? objective.nextSpawnAt !== null && objective.nextSpawnAt > time : objective.nextSpawnAt === null;
    c("objectives_sane", ok, () => `${objective.id} status=${objective.status} nextSpawnAt=${objective.nextSpawnAt} at time ${time}`);
  }
  const ids = snap.objectives.map((objective) => objective.id);
  const events = sample.raw.events?.Events || [];
  if (/swift/i.test(snap.game.mode)) {
    c("objectives_ruleset", !ids.some((id) => id === "grubs" || id === "herald" || id === "atakhan"), () => `Swiftplay shows ${ids.join(", ")}`);
    const baron = snap.objectives.find((objective) => objective.id === "baron");
    if (!events.some((event) => event.EventName === "BaronKill")) {
      c("objectives_ruleset", Boolean(baron) && (time < 720 ? baron!.nextSpawnAt === 720 : baron!.status === "up"), () => `Swiftplay Baron before first kill: ${JSON.stringify(baron)} at ${time}`);
    }
    const elder = snap.objectives.find((objective) => objective.id === "elder");
    if (!events.some((event) => event.EventName === "DragonKill" && /elder/i.test(event.DragonType || ""))) {
      c("objectives_ruleset", Boolean(elder) && (time < 900 ? elder!.nextSpawnAt === 900 : elder!.status === "up"), () => `Swiftplay Elder before first kill: ${JSON.stringify(elder)} at ${time}`);
    }
  } else if (snap.objectives.length) {
    c("objectives_ruleset", !ids.includes("atakhan"), () => `SR shows Atakhan: ${ids.join(", ")}`);
  }

  // --- names resolve ---
  const allNames = [
    ...steps.map((step) => step.item), ...recs.map((rec) => rec.item), ...recs.flatMap((rec) => rec.nextStep ? [rec.nextStep.item] : []),
    ...(moment?.buyNow || []).map((buy) => buy.item), ...(moment?.goals || []).map((goal) => goal.item),
  ];
  for (const name of allNames) {
    const found = findItem(catalog, name);
    c("names_resolve", Boolean(found && key(found.name) === key(name)), () => `"${name}" resolves to ${found ? `"${found.name}" (${found.id})` : "nothing"}`);
  }

  // --- boots ---
  const hasCompleted = items.some((item) => isCompletedId(catalog, item.id));
  const bootsBlocked = [...avoid].some((name) => /greaves|boots|shoes|treads|steelcaps/.test(name)) || sample.sold.some((id) => isUpgradedBoots(catalog, id));
  if (hasCompleted && !hasBoots && !bootsBlocked && !/cassiopeia/i.test(snap.activePlayer.champion)) {
    const early = unowned.slice(0, 2);
    c("boots_early", early.some((step) => isUpgradedBoots(catalog, step.itemId)), () => `no boots, owns a completed item, but next steps are ${early.map((s) => s.item).join(", ") || "(none)"}; path=${pathText()}`);
  }

  // --- conditional top-build options need a heavy enemy signal ---
  if (snap.buildPath.source === "meta") {
    const entry = metaBuildFor(snap.activePlayer.champion, snap.activePlayer.position, snap.dataDragonVersion);
    const options = entry ? entry.slots.flatMap((slot) => slot.options) : [];
    for (const step of unowned) {
      const same = options.filter((option) => key(option.item) === key(step.item));
      if (!same.length || same.some((option) => !option.when)) continue;
      const signal = counterSignalFor(same[0].item, same[0].when, same[0].condition);
      c("meta_conditional_heavy", signalHeavy(snap.enemyProfile, signal),
        () => `${step.item} (${step.status}, when=${same[0].when}) on the path but signal ${signal} is not heavy (${snap.enemyProfile ? "profile present" : "no profile"}); path=${pathText()}`);
    }
  }

  // --- exclusive item groups (lib/item-groups.ts) ---
  const recipe = itemRecipe(catalog);
  const nameOf = (id: number) => catalog.byId.get(id)?.name || String(id);
  const clash = (id: number, planned: number[] = []) => conflict(id, owned, planned, recipe);
  const groupItems: Array<[number, string]> = [
    ...recs.map((rec) => [rec.itemId, `recommendation ${rec.item}`] as [number, string]),
    ...recs.flatMap((rec) => rec.nextStep ? [[rec.nextStep.itemId, `${rec.item}.nextStep ${rec.nextStep.item}`] as [number, string]] : []),
    ...steps.filter((step) => step.status === "next" || step.status === "later").map((step) => [step.itemId, `path ${step.status} ${step.item}`] as [number, string]),
  ];
  for (const [id, where] of groupItems) {
    const found = clash(id);
    c("no_group_conflict", !found, () => `${where} is locked by owned ${found!.blocking.map(nameOf).join(", ")} (${found!.label}); inv=[${ownedNames}]`);
  }
  const bought: number[] = [];
  for (const buy of moment?.buyNow || []) {
    if (buy.itemId === CONTROL_WARD) continue;
    const found = clash(buy.itemId, bought);
    c("no_group_conflict", !found, () => `buyNow ${buy.item} is locked by ${found!.blocking.map(nameOf).join(", ")} (${found!.label}); inv=[${ownedNames}]; buyNow=${moment!.buyNow.map((b) => b.item).join(", ")}`);
    bought.push(buy.itemId);
  }
  const pathIds = steps.filter((step) => step.status !== "skipped").map((step) => step.itemId);
  const perGroup = new Map<string, { max: number; ids: number[] }>();
  for (const id of new Set(pathIds)) {
    for (const group of groupsOf(id)) {
      const entry = perGroup.get(group.key) || { max: group.max, ids: [] };
      entry.ids.push(id);
      perGroup.set(group.key, entry);
    }
  }
  for (const [group, entry] of perGroup) {
    if (entry.max !== 1) continue;
    c("no_group_conflict", entry.ids.length <= 1, () => `path holds ${entry.ids.map(nameOf).join(" + ")} from max-1 group ${group}; path=${pathText()}`);
  }

  // --- champion scaling ↔ item fit ---
  const scaling = snap.scaling;
  if (scaling) {
    const preferred = new Set((brief?.preferredItems || []).map(key));
    const fitChecked: Array<[number, string, string]> = [
      ...recs.map((rec) => [rec.itemId, rec.item, "recommendation"] as [number, string, string]),
      ...unowned.filter((step) => step.status !== "skipped").map((step) => [step.itemId, step.item, `path ${step.status}`] as [number, string, string]),
    ];
    for (const [id, item, where] of fitChecked) {
      const catalogItem = catalog.byId.get(id);
      const exempt = owned.has(id) || pinned.has(key(item)) || preferred.has(key(item)) || !catalogItem;
      c("item_fits_scaling", exempt || itemFitsScaling(catalogItem!, scaling), () => `${where} ${item} (${catalogItem?.scaling}) does not fit ${snap.activePlayer.champion} (${scaling}); path=${pathText()}`);
    }
  }

  // --- heavy resist signal → a visible, actionable counter card ---
  for (const pick of snap.counterPicks || []) {
    if (pick.level !== "heavy" || pick.itemId === null) continue;
    const card = snap.recommendations.slice(0, 3).find((rec) => rec.itemId === pick.itemId);
    const actionable = Boolean(card && (card.action === "buy" || card.swapPlan || /Inventory full/.test(card.trigger)));
    c("heavy_counter_visible", actionable, () => `${pick.signal} heavy, counter ${pick.item}: top cards ${snap.recommendations.slice(0, 3).map((rec) => `${rec.item}(${rec.action})`).join(", ")}; path=${pathText()}; inv=[${ownedNames}]`);
  }

  // --- top build (researched; any champion) ---
  // The route this game follows (lib/build-routes.ts): another route's items are not off-meta for it.
  const topBuild = metaBuildFor(snap.activePlayer.champion, snap.activePlayer.position, snap.dataDragonVersion, snap.buildRoute?.chosen);
  if (topBuild && !brief?.pinnedBuild?.length && !brief?.importedBuild?.items.length) {
    const offMetaNames = new Set(topBuild.offMeta.map((entry) => key(entry.item)).filter((name) => !isMetaItem(topBuild, name)));
    const offMeta = steps.filter((step) => offMetaNames.has(key(step.item)) && !owned.has(step.itemId));
    c("meta_no_offmeta", snap.buildPath.source === "meta" && !offMeta.length,
      () => `${snap.activePlayer.champion}: source=${snap.buildPath.source}${offMeta.length ? `, un-owned off-meta ${offMeta.map((step) => step.item).join(", ")}` : ""}; path=${pathText()}`);
  }
}

// Item groups: the disk cache for this patch if present, else the bundled table; never a 16 MB download from the check.
configureItemGroups({ network: false });
// Champion traits: this patch's disk cache if present, else the bundled table; never a CommunityDragon download.
configureChampionTraits({ network: false });
const catalog = await getItemCatalog();
// Loaded before the first sample (the live poll never waits for them), so every sample uses the same tables.
if (!catalog.fallback) await Promise.all([ensureItemGroups(catalog.version, (id) => catalog.byId.has(id)), ensureChampionTraits(catalog.version, await loadChampionIndex(catalog.version), [])]);
// Researched top builds from <memory>/meta-research (read from disk only; no research runs), as the live route does.
await ensureResearchLoaded();
console.log(`Rift Lens replay check · memory: ${memoryRoot()} · Data Dragon ${catalog.version} (${catalog.byId.size} items)`);
if (catalog.byId.size < 100) {
  console.log("SKIPPED: Data Dragon is unreachable (fallback catalog only); replay invariants need the real item catalog.");
  process.exit(0);
}

// Partial records (live screen opened mid-game) miss earlier purchases, so a rebuilt inventory would be wrong;
// those games are covered by their raw capture instead.
const records = loadRecords().filter((record) => record.durationSeconds >= 300 && !record.remake && !record.partial);
type Entry = { source: ReplayGame["source"] | "follow"; name: string; run: () => Promise<GameResult> };
const rawGames = loadRawGames(catalog);
/** Who to play as in the follow games: every researched build, and the first champion of each class without one. */
const index = await loadChampionIndex(catalog.version);
const researched = researchedBuilds().map((build) => ({ champion: build.champion, role: build.role as string }));
const classes = new Set<string>();
const unresearched = [...new Set([...index.values()])].sort((a, b) => a.id.localeCompare(b.id)).flatMap((entry) => {
  if (META_ROLES.some((role) => metaBuildFor(entry.name, role, catalog.version))) return [];
  const kind = buildClass(championTraits(entry.name, index));
  if (classes.has(kind)) return [];
  classes.add(kind);
  return [{ champion: entry.name, role: "MIDDLE" }];
});
const enemyTeams = [...new Set([0, rawGames.length >> 1, rawGames.length - 1])].flatMap((at) => rawGames[at]?.samples.filter((sample) => !isSpectating(sample.raw)).at(-1) ?? []);
const games: Entry[] = [
  ...rawGames.map((game): Entry => ({ source: "raw", name: game.name, run: () => replay(game) })),
  ...records.map((record): Entry => ({ source: "record", name: record.id, run: () => replay(recordGame(record, catalog)) })),
  ...[...researched, ...unresearched].map((pick): Entry => ({ source: "follow", name: `follow-${key(pick.champion)}-${pick.role.toLowerCase()}`, run: () => follow(pick.champion, pick.role) })),
].filter((game) => !filters.length || filters.some((filter) => game.name.includes(filter)));

type GameResult = { line: string; log: string[]; entries: Array<[string, { pass: number; fail: Failure[] }]>; samples: number; errors: number };
async function replay(game: ReplayGame): Promise<GameResult> {
  pathHistory.clear();
  for (const name of stats.keys()) stats.set(name, { pass: 0, fail: [] });
  const log: string[] = [];
  let samples = 0;
  let errors = 0;
  // Each game twice: with the player's real memory (getPlayerBrief) and as a fresh player with no history,
  // so the history path and the inventory/default paths are both exercised.
  for (const [mode, loadBrief] of [["", getPlayerBrief], [" no-brief", async () => null]] as const) {
    // Every run on its own: recorded games share one synthetic roster (one gameId), so a route or signal latched in one
    // would carry over to the next. The player's saved route choice (valid for hours) is left out too.
    resetGameMemory();
    resetRouteMemory();
    clearHistory();
    for (const sample of game.samples) {
      // Spectator / replay samples (captured before the capture skipped them) have no player of your own: not a failure.
      if (isSpectating(sample.raw)) continue;
      const run = mode ? { ...sample, note: `${sample.note},${mode}` } : sample;
      let snap: LiveGameSnapshot;
      try {
        snap = await normalizeLiveData(sample.raw, { loadBrief, soldItemIds: () => sample.sold });
      } catch (error) {
        errors += 1;
        log.push(`  ERROR ${game.name} @${clock(sample.time)}${mode}: normalizeLiveData threw ${error instanceof Error ? error.message : error}`);
        continue;
      }
      samples += 1;
      checkSample(game, run, snap, catalog, await getItemCatalog(snap.game));
      if (verbose) log.push(`  ${game.name} ${clock(sample.time)} ${run.note} path=${snap.buildPath.steps.map((s) => `${s.item}(${s.status[0]})`).join(" > ")} rec0=${snap.recommendations[0]?.item}`);
    }
  }
  const fails = [...stats.values()].reduce((sum, entry) => sum + entry.fail.length, 0);
  const line = `  ${game.source === "raw" ? "raw   " : "record"} ${game.name.padEnd(42)} ${game.champion.padEnd(10)} ${game.mode.padEnd(10)} ${String(game.samples.length).padStart(4)} samples  ${fails ? `${fails} FAIL` : "ok"}`;
  return { line, log, entries: [...stats].filter(([, entry]) => entry.pass || entry.fail.length), samples, errors };
}

/** Plays a champion by the card alone, in both price rulesets, against each enemy team: the path may only get shorter. */
async function follow(champion: string, role: string): Promise<GameResult> {
  for (const name of stats.keys()) stats.set(name, { pass: 0, fail: [] });
  const name = `follow-${key(champion)}-${role.toLowerCase()}`;
  const log: string[] = [];
  let samples = 0;
  for (const mode of ["SWIFTPLAY", "CLASSIC"]) for (const team of enemyTeams) {
    resetGameMemory();
    resetRouteMemory();
    clearHistory();
    // An enemy holding a Swiftplay copy of an item makes it a Swiftplay-priced game whatever the mode says (as in the app).
    let prices = await getItemCatalog(mode);
    let held: number[] = [];
    let gold = mode === "CLASSIC" ? 500 : 1400;
    let last = null as { ahead: string[]; bought: string; threats: string } | null;
    const riotId = team.raw.activePlayer?.riotId;
    for (let step = 0; step < 80; step++) {
      const items = held.map((id) => ({ itemID: id, displayName: prices.byId.get(id)!.name, price: prices.byId.get(id)!.cost, count: 1 }));
      const sample: ReplaySample = {
        time: 100 + step * 15, sold: [], note: `${mode}, ${gold}g`,
        raw: {
          ...team.raw, events: { Events: [] }, gameData: { ...team.raw.gameData, gameMode: mode, gameTime: 100 + step * 15 },
          activePlayer: { ...team.raw.activePlayer, currentGold: gold, championStats: {} },
          allPlayers: team.raw.allPlayers!.map((player) => player.riotId === riotId ? { ...player, championName: champion, position: role, isDead: false, respawnTimer: 0, items } : player),
        },
      };
      const snap = await normalizeLiveData(sample.raw, { loadBrief: async () => null, soldItemIds: () => [] });
      samples += 1;
      prices = await getItemCatalog(snap.game);
      const ahead = snap.buildPath.steps.filter((entry) => entry.status !== "owned" && entry.status !== "skipped").map((entry) => entry.item);
      // A threat that grew between two buys (the enemies' item lead counts from the player's first item) may move the path.
      const threats = Object.values(snap.enemyProfile || {}).map((signal) => signal && typeof signal === "object" ? signal.level : "").join();
      const before = last;
      if (before && before.threats === threats) {
        const expected = before.ahead.filter((item) => item !== before.bought);
        check("follow_keeps_path", expected.every((item, at) => ahead[at] === item), name, sample,
          () => `bought ${before.bought}: ${expected.join(" > ")} became ${ahead.join(" > ")}; inv=[${items.map((item) => item.displayName).join(", ")}]`);
      }
      if (verbose) log.push(`  ${name} ${mode} ${ahead.join(" > ")} inv=[${items.map((item) => item.displayName).join(", ")}] threats=${threats}`);
      const next = snap.recommendations[0]?.nextStep;
      // Done: six slots filled, so the card is a swap (or there is none).
      if (!next) {
        check("follow_keeps_path", held.length >= 6 || !ahead.length, name, sample, () => `stuck with ${held.length} items and ${ahead.join(" > ")} left`);
        break;
      }
      gold = Math.max(gold, next.cost);
      const pool = new Map<number, number>();
      for (const id of held) pool.set(id, (pool.get(id) || 0) + 1);
      const use = (id: number) => { for (const child of prices.byId.get(id)?.from || []) { if ((pool.get(child) || 0) > 0) pool.set(child, pool.get(child)! - 1); else use(child); } };
      use(next.itemId);
      held = [...[...pool].flatMap(([id, count]) => Array.from({ length: count }, () => id)), next.itemId];
      gold -= next.cost;
      last = { ahead, bought: next.item, threats };
      if (held.length > 6) { check("follow_keeps_path", false, name, sample, () => `the card overfilled the inventory: ${held.map((id) => prices.byId.get(id)?.name).join(", ")}`); break; }
    }
  }
  const fails = [...stats.values()].reduce((sum, entry) => sum + entry.fail.length, 0);
  const line = `  follow ${name.padEnd(42)} ${champion.padEnd(10)} ${"both".padEnd(10)} ${String(samples).padStart(4)} samples  ${fails ? `${fails} FAIL` : "ok"}`;
  return { line, log, entries: [...stats].filter(([, entry]) => entry.pass || entry.fail.length), samples, errors: 0 };
}

await ensureRouteChoicesLoaded();
if (isWorker) {
  process.on("message", async (at: number) => process.send!({ at, result: await games[at].run() }));
  process.send!("ready");
  await new Promise(() => undefined);
}

/** Every game's result, in game order: here, or handed one at a time to worker processes. */
async function replayAll(): Promise<GameResult[]> {
  const results: GameResult[] = [];
  const workers = Math.min(jobs, games.length);
  if (workers < 2) {
    for (const game of games) results.push(await game.run());
    return results;
  }
  let next = 0;
  await Promise.all(Array.from({ length: workers }, () => new Promise<void>((resolve, reject) => {
    const child = fork(fileURLToPath(import.meta.url), [...process.argv.slice(2), "--worker"], { execArgv: process.execArgv, stdio: ["ignore", "ignore", "inherit", "ipc"] });
    child.on("message", (message: "ready" | { at: number; result: GameResult }) => {
      if (message !== "ready") results[message.at] = message.result;
      if (next < games.length) child.send(next++);
      else { child.removeAllListeners("exit"); child.kill(); resolve(); }
    });
    child.on("exit", (code) => reject(new Error(`A replay worker stopped early (exit code ${code}).`)));
  })));
  return results;
}
const results = await replayAll();

for (const name of stats.keys()) stats.set(name, { pass: 0, fail: [] });
for (const result of results) {
  for (const row of result.log) console.log(row);
  for (const [name, entry] of result.entries) { stats.get(name)!.pass += entry.pass; stats.get(name)!.fail.push(...entry.fail); }
}
const sampleCount = results.reduce((sum, result) => sum + result.samples, 0);
const errors = results.reduce((sum, result) => sum + result.errors, 0);

const rawCount = games.filter((game) => game.source === "raw").length;
console.log(`\nGames (${rawCount} raw captures, ${games.filter((game) => game.source === "record").length} recorded games, ${games.filter((game) => game.source === "follow").length} builds followed; ${sampleCount} snapshots${errors ? `, ${errors} errors` : ""}):`);
console.log(results.map((result) => result.line).join("\n") || "  (none found)");
const groupStatus = itemGroupsStatus();
console.log(`Item groups: ${groupStatus.groups} exclusive groups from ${groupStatus.origin} (patch ${groupStatus.patch}).`);
console.log("\nInvariants:");
let failed = 0;
for (const [name, entry] of stats) {
  const status = entry.fail.length ? "FAIL" : entry.pass ? "pass" : "n/a ";
  console.log(`  ${status} ${name.padEnd(26)} ${String(entry.pass).padStart(5)} ok ${String(entry.fail.length).padStart(4)} fail  — ${INVARIANTS[name]}`);
  if (entry.fail.length) failed += 1;
  for (const failure of entry.fail.slice(0, 3)) console.log(`         ${failure.game} @${clock(failure.time)} (${failure.note}): ${failure.detail}`);
}
console.log(`\n${failed ? `${failed} invariant(s) FAILED` : "All invariants passed"}${errors ? `; ${errors} sample(s) threw` : ""}.`);
process.exit(failed || errors ? 1 : 0);
