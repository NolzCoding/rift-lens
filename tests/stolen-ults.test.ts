// Enemy ultimates for a champion that takes them (lib/stolen-ults.ts): found by Riot's text, answers checked, one lookup
// for the enemies still missing, best first.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/stolen-ults.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const memory = await mkdtemp(path.join(os.tmpdir(), "rift-lens-ults-"));
process.env.RIFT_LENS_MEMORY_DIR = memory;
after(() => rm(memory, { recursive: true, force: true }));

const { loadChampionIndex } = await import("@/lib/champion-data");
const { getItemCatalog, loadChampionContext, normalizeLiveData } = await import("@/lib/live-game");
const { requestStolenUlts, scheduleLiveStolenUlts, stealsUltimates, stolenUltsPrompt, stolenUltsView, validateStolenUlts } = await import("@/lib/stolen-ults");
type Queue = NonNullable<Parameters<typeof requestStolenUlts>[5]>;

const catalog = await getItemCatalog();
const index = await loadChampionIndex(catalog.version);
const online = !catalog.fallback && index.size > 100;
const ENEMIES = ["Amumu", "Jinx", "Zed", "Thresh", "Ornn"];

const ult = (champion: string, name: string, text: string) => ({ champion, image: champion, name, text });
const THIEF = ult("Sylas", "Hijack", "Sylas steals the enemy's ultimate ability and can cast it freely.");
const TARGETS = [ult("Amumu", "Curse of the Sad Mummy", "Stuns enemies around him."), ult("Jinx", "Super Mega Death Rocket!", "Fires a rocket.")];
const row = (champion: string, score: number) => ({ champion, score, does: `${champion} does this.`, use: "Use it now." });
const answer = (ults: unknown[], extra = {}) => ({ champion: "Sylas", ults, sources: [{ url: "https://example.com/a", site: "Example", read: "page" }], ...extra });

test("an ultimate that takes another's is found by its text; stealing stats, armor or health is not it", () => {
  assert.ok(stealsUltimates(THIEF.text));
  assert.ok(stealsUltimates("Copies the target's ultimate."));
  for (const text of ["Drags his victim to another dimension and steals a portion of their stats.", "Steals Health and Armor. The ultimate is stronger later.", "Fires her ultimate rocket."]) assert.equal(stealsUltimates(text), false, text);
});

test("in Riot's current data that is exactly the champions whose ultimate does it", { skip: !online }, async () => {
  const payload = await (await fetch(`https://ddragon.leagueoflegends.com/cdn/${catalog.version}/data/en_US/championFull.json`)).json() as { data: Record<string, { name: string; spells: Array<{ description: string }> }> };
  const found = Object.values(payload.data).filter((champion) => stealsUltimates(champion.spells[3].description)).map((champion) => champion.name);
  assert.deepEqual(found, ["Sylas"]);
});

test("answers: only champions that were asked for, scores 1-10, both texts, a source, the right champion", () => {
  const checked = validateStolenUlts(answer([row("Amumu", 10), row("Jinx", 40), row("Garen", 7)]), THIEF, TARGETS);
  assert.ok(checked.ok);
  assert.deepEqual(checked.ults.map((entry) => [entry.champion, entry.score]), [["Amumu", 10]]);
  assert.equal(validateStolenUlts(answer([row("Jinx", 0)]), THIEF, TARGETS).ok, false);
  assert.equal(validateStolenUlts(answer([row("Amumu", 9)], { sources: [] }), THIEF, TARGETS).ok, false);
  assert.equal(validateStolenUlts(answer([row("Amumu", 9)], { champion: "Lux" }), THIEF, TARGETS).ok, false);
  assert.equal(validateStolenUlts(null, THIEF, TARGETS).ok, false);
  assert.match(stolenUltsPrompt(THIEF, TARGETS, "16.24.1"), /Win rates and popularity are not reasons/);
});

/** A queue that only notes what it is asked to run. */
const noting = () => {
  const ids: string[] = [];
  return { ids, queue: { request: (spec: { id: string }) => { ids.push(spec.id); }, status: () => null } as unknown as Queue };
};

test("stored ultimates come best first, one lookup covers the missing ones, a rewritten ultimate counts as missing", { skip: !online }, async () => {
  const basis = async (champion: string) => { const r = (await loadChampionContext(catalog.version, champion, index)).abilities[3]; return `${r.name}|${r.description}`; };
  const entry = async (champion: string, score: number) => ({ ...row(champion, score), basis: await basis(champion), researchedAt: "2026-12-22T00:00:00.000Z" });
  await mkdir(path.join(memory, "stolen-ults"), { recursive: true });
  await writeFile(path.join(memory, "stolen-ults", "sylas.json"), JSON.stringify({
    version: 1, champion: "Sylas", sources: [],
    ults: { zed: await entry("Zed", 5), amumu: await entry("Amumu", 9), ornn: { ...(await entry("Ornn", 9)), basis: "Old name|Old text" } },
  }));
  const { ids, queue } = noting();
  const view = await stolenUltsView("Sylas", ENEMIES, catalog.version, index, queue);
  assert.deepEqual(view?.ults.map((entry) => [entry.champion, entry.score]), [["Amumu", 9], ["Zed", 5], ["Jinx", null], ["Ornn", null], ["Thresh", null]]);
  assert.ok(view.ults.every((entry) => entry.does.length > 10), "Riot's text stands in until it is judged");
  assert.equal(view.research, "missing");
  await requestStolenUlts("Sylas", ENEMIES, catalog.version, index, "now", queue);
  await requestStolenUlts("Sylas", [...ENEMIES].reverse(), catalog.version, index, "now", queue);
  assert.deepEqual(ids, ["stolen-ults:sylas:jinx+ornn+thresh", "stolen-ults:sylas:jinx+ornn+thresh"], "the same job whatever the order");
  await requestStolenUlts("Sylas", ["Amumu", "Zed"], catalog.version, index, "now", queue);
  assert.equal(ids.length, 2, "nothing missing, nothing asked");
});

test("any other champion gets nothing and starts nothing", { skip: !online }, async () => {
  const { ids, queue } = noting();
  assert.equal(await stolenUltsView("Skarner", ENEMIES, catalog.version, index, queue), null);
  await requestStolenUlts("Skarner", ENEMIES, catalog.version, index, "now", queue);
  scheduleLiveStolenUlts({ stolenUlts: null, gameResult: null, dataDragonVersion: catalog.version }, Promise.resolve(index));
  assert.deepEqual(ids, []);
});

test("live: the snapshot has the enemy team's ultimates, not the allies'", { skip: !online }, async () => {
  const player = (mine: string, who: string, champion: string, team: string) => ({
    championName: champion, riotId: `${who}${mine}#EUW`, summonerName: `${who}${mine}`, team, position: "", level: 6, isDead: false, respawnTimer: 0,
    scores: { kills: 0, deaths: 0, assists: 0, creepScore: 0 }, items: [], summonerSpells: {},
  });
  const game = (champion: string) => normalizeLiveData({
    activePlayer: { riotId: `Me${champion}#EUW`, summonerName: `Me${champion}`, currentGold: 500, level: 6, championStats: { currentHealth: 900, maxHealth: 900 } },
    allPlayers: [player(champion, "Me", champion, "ORDER"), player(champion, "A1", "Lux", "ORDER"), ...ENEMIES.map((enemy, at) => player(champion, `E${at}`, enemy, "CHAOS"))],
    events: { Events: [] }, gameData: { gameMode: champion === "Sylas" ? "SWIFTPLAY" : "CLASSIC", gameTime: 400, mapName: "Map11", mapNumber: 11 },
  } as never, { loadBrief: async () => null, soldItemIds: () => [] });
  assert.deepEqual((await game("Sylas")).stolenUlts?.ults.map((entry) => entry.champion).sort(), [...ENEMIES].sort());
  assert.equal((await game("Skarner")).stolenUlts, undefined);
});
