// HELP ME buys (lib/live-help-build.ts): the AI names an item, Rift Lens prices it from the inventory.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/live-help-build.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ItemCatalog, ItemInfo } from "@/lib/live-game";
import { resolveBuys } from "@/lib/live-help-build";
import type { LiveGameSnapshot, LiveHelpAdvice } from "@/lib/types";

const ITEMS: ItemInfo[] = [
  { id: 1036, name: "Long Sword", cost: 350, tags: ["Damage"] },
  { id: 3133, name: "Caulfield's Warhammer", cost: 1050, tags: ["Damage"], from: [1036, 1036] },
  { id: 3134, name: "Serrated Dirk", cost: 1000, tags: ["Damage"], from: [1036, 1036] },
  { id: 6692, name: "Eclipse", cost: 2900, tags: ["Damage"], from: [3133, 3134] },
];
const norm = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
const catalog: ItemCatalog = { version: "test", byId: new Map(ITEMS.map((item) => [item.id, item])), byName: new Map(ITEMS.map((item) => [norm(item.name), item])), fallback: false };
const buy = (items: Array<[id: number, count: number]>, item: string, currentGold = 400) => resolveBuys(
  { buyOptions: [{ item, targetItem: "Eclipse", timing: "next-recall", reason: "" }] } as unknown as Pick<LiveHelpAdvice, "buyOptions">,
  { activePlayer: { currentGold, items: items.map(([id, count]) => ({ id, count, name: catalog.byId.get(id)!.name })) }, buildPath: null } as unknown as LiveGameSnapshot, catalog)[0];

test("a component's price counts the pieces already owned", () => {
  const result = buy([[1036, 2]], "Caulfield's Warhammer");
  assert.deepEqual([result.item, result.cost, result.affordable], ["Caulfield's Warhammer", 350, true], "was 1050 gold: 'not affordable' with 400 gold in hand");
  assert.equal(buy([], "Caulfield's Warhammer").cost, 1050);
});

test("a component the player already has is not told to be bought again", () => {
  assert.notEqual(buy([[3133, 1]], "Caulfield's Warhammer").item, "Caulfield's Warhammer");
  assert.equal(buy([[1036, 1]], "Long Sword").item, "Long Sword", "the recipe needs four of them");
});
