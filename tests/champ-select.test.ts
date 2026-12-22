// The champ select view (lib/champ-select.ts) against a made-up League client and a fake AI CLI: which research it starts.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/champ-select.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, mock, test } from "node:test";

const memory = await mkdtemp(path.join(os.tmpdir(), "rift-lens-select-"));
process.env.RIFT_LENS_MEMORY_DIR = memory;
process.env.RIFT_LENS_LOL_DIR = memory;
// Never a real model: a CLI that says it is out of usage.
process.env.RIFT_LENS_CLAUDE_PATH = path.join(memory, "claude.mjs");
await writeFile(process.env.RIFT_LENS_CLAUDE_PATH, `process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(JSON.stringify({ type: "result", is_error: true, result: "usage limit reached" })));`);
await writeFile(path.join(memory, "ai-settings.json"), JSON.stringify({ provider: "claude", version: 2 }));
await writeFile(path.join(memory, "champion-pool.json"), JSON.stringify({ version: 1, updatedAt: "", champions: [{ champion: "Skarner", roles: ["JUNGLE", "BOTTOM"] }, { champion: "Caitlyn", roles: ["BOTTOM"] }] }));
await mkdir(path.join(memory, "cache"), { recursive: true });

const client: Record<string, unknown> = {};
const server = http.createServer((request, response) => {
  const body = client[(request.url || "").split("?")[0]];
  response.statusCode = body === undefined ? 404 : 200;
  response.end(JSON.stringify(body ?? {}));
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address() as AddressInfo;
await writeFile(path.join(memory, "lockfile"), `LeagueClient:1:${port}:test:https`);
const original = https.request;
https.request = ((options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => http.request({ ...options, port }, callback)) as typeof https.request;
syncBuiltinESMExports();
after(() => { https.request = original; syncBuiltinESMExports(); server.close(); mock.timers.reset(); });

const { champSelectView, savePool } = await import("@/lib/champ-select");
const { getItemCatalog } = await import("@/lib/live-game");
const { researchQueue } = await import("@/lib/research-queue");
const online = !(await getItemCatalog()).fallback; // Data Dragon unreachable: nothing to test against.

const asked: string[] = [];
const request = researchQueue.request;
// Records what is asked for instead of running it.
researchQueue.request = (spec, priority) => { asked.push(`${priority} ${spec.id}`); };
after(() => { researchQueue.request = request; });
beforeEach(() => { asked.length = 0; for (const key of Object.keys(client)) delete client[key]; });

const ME = 1;
function select(champion: { locked?: number; hover?: number; turn?: boolean }, extra: { queue?: object; position?: string; spells?: number[] } = {}) {
  client["/lol-gameflow/v1/session"] = { phase: "ChampSelect", gameData: { queue: extra.queue || { id: 420, mapId: 11, gameMode: "CLASSIC" } } };
  client["/lol-champ-select/v1/session"] = {
    localPlayerCellId: ME, theirTeam: [], bans: {},
    myTeam: [{ cellId: ME, team: 1, championId: champion.locked || 0, championPickIntent: champion.hover || 0, assignedPosition: extra.position ?? "bottom", spell1Id: extra.spells?.[0], spell2Id: extra.spells?.[1] }],
    actions: [[{ actorCellId: ME, type: "pick", championId: champion.locked, isInProgress: Boolean(champion.turn), completed: !champion.turn }]],
  };
}
const now = () => asked.filter((entry) => entry.startsWith("now "));
const [JINX, ASHE, CAITLYN, FIZZ] = [222, 22, 51, 105];

test("flicking through champions starts no research; one that stays hovered, or is locked in, does", { skip: !online }, async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  for (const hover of [JINX, ASHE, JINX, ASHE]) { select({ hover }); await champSelectView(); mock.timers.tick(3000); }
  assert.deepEqual(now(), [], "was one AI call per champion looked at");
  await champSelectView();
  mock.timers.tick(3000);
  await champSelectView();
  assert.deepEqual([...new Set(now())], ["now loadout-research:ashe-bottom"]);
  asked.length = 0;
  select({ locked: JINX });
  await champSelectView();
  assert.deepEqual(now(), ["now loadout-research:jinx-bottom"]);
  asked.length = 0;
  select({ hover: CAITLYN });
  await champSelectView();
  assert.deepEqual(now(), ["now loadout-research:caitlyn-bottom"], "a pool champion is wanted anyway");
  mock.timers.reset();
});

test("a champion shown during your own pick turn is hovered, not locked: the suggestions stay", { skip: !online }, async () => {
  select({ locked: CAITLYN, turn: true });
  assert.equal((await champSelectView()).myLocked, false);
  select({ locked: CAITLYN });
  assert.equal((await champSelectView()).myLocked, true);
});

test("ARAM's champ select starts no Summoner's Rift research and shows no lane advice", { skip: !online }, async () => {
  select({ locked: JINX }, { queue: { id: 450, mapId: 12, gameMode: "ARAM" }, position: "" });
  const view = await champSelectView();
  assert.equal(view.active, false);
  assert.deepEqual(asked, []);
});

test("Swiftplay: the role chosen in the lobby, or Smite, decides whose runes are shown", { skip: !online }, async () => {
  const queue = { id: 480, mapId: 11, gameMode: "SWIFTPLAY" };
  const role = async () => (await champSelectView()).loadout?.role;
  select({ locked: FIZZ }, { queue, position: "" });
  assert.equal(await role(), "MIDDLE", "the usual role: Fizz has a bot-lane build in the shipped research, whose file came first");
  client["/lol-lobby/v2/lobby"] = { localMember: { playerSlots: [{ championId: FIZZ, positionPreference: "TOP" }, { championId: JINX, positionPreference: "BOTTOM" }] } };
  assert.equal(await role(), "TOP");
  delete client["/lol-lobby/v2/lobby"];
  select({ locked: FIZZ }, { queue, position: "", spells: [4, 11] });
  asked.length = 0;
  assert.equal(await role(), "JUNGLE");
  assert.deepEqual(now(), ["now loadout-research:fizz-jungle", "now jungle-plans:fizz-swiftplay"]);
});

test("outside champ select the pool is researched ahead of time, each once; a removed champion no longer", { skip: !online }, async () => {
  await champSelectView();
  assert.deepEqual([...asked].sort(), [
    "ahead jungle-plans:skarner-ranked", "ahead jungle-plans:skarner-swiftplay",
    "ahead loadout-research:caitlyn-bottom", "ahead loadout-research:skarner-bottom", "ahead loadout-research:skarner-jungle",
    "ahead matchup-research:caitlyn-bottom", "ahead matchup-research:skarner-bottom", "ahead matchup-research:skarner-jungle",
  ]);
  await savePool([{ champion: "Caitlyn", roles: ["BOTTOM"] }]);
  asked.length = 0;
  await champSelectView();
  assert.ok(!asked.some((entry) => /skarner/.test(entry)));
});
