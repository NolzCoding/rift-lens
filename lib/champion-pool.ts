import path from "node:path";

import { championKey, memoryRoot, readJson, writeJsonAtomic } from "@/lib/memory-store";
import { isMetaRole, type MetaRole } from "@/lib/meta-builds";

// The champions the player plays and in which roles: the saved pool (<memory>/champion-pool.json) and, in Swiftplay, the
// two champion + role choices made in the lobby. Champ select (lib/champ-select.ts) and the build research read both.

export type PoolEntry = { champion: string; roles: MetaRole[] };
export type PoolFile = { version: 1; updatedAt: string; champions: PoolEntry[] };
const poolFile = () => path.join(memoryRoot(), "champion-pool.json");

export async function readPool(): Promise<PoolFile | null> {
  const stored = await readJson<PoolFile>(poolFile());
  return stored?.version === 1 && Array.isArray(stored.champions) ? stored : null;
}

export const writePool = (champions: PoolEntry[]) =>
  writeJsonAtomic(poolFile(), { version: 1, updatedAt: new Date().toISOString(), champions } satisfies PoolFile);

/** The role the player set for a champion of the pool (its first one). */
export const poolRole = (pool: readonly PoolEntry[], champion: string): MetaRole | null =>
  pool.find((entry) => championKey(entry.champion) === championKey(champion))?.roles.find(isMetaRole) || null;

/** The League client's lobby (/lol-lobby/v2/lobby): in Swiftplay the player's two champion + role choices. */
export type Lobby = { localMember?: { playerSlots?: Array<{ championId?: number; positionPreference?: string }> } };

/** The role chosen in the Swiftplay lobby for this champion; null when it was not chosen there, or for both roles. */
export function swiftplayRole(lobby: Lobby | null | undefined, championId: number | undefined): MetaRole | null {
  const slots = lobby?.localMember?.playerSlots;
  if (!championId || !Array.isArray(slots)) return null;
  const roles = [...new Set(slots.filter((slot) => slot?.championId === championId).map((slot) => (slot.positionPreference || "").toUpperCase()).filter(isMetaRole))];
  return roles.length === 1 ? roles[0] : null;
}

/** Modes with other maps or other rules: no lanes, junglers or Summoner's Rift builds. */
export const OFF_RIFT = /aram|arena|cherry|urf|nexusblitz|ultbook|swarm|strawberry|brawl|tutorial|practicetool/i;
export type Gameflow = { phase?: string; gameData?: { queue?: { id?: number; mapId?: number; gameMode?: string; description?: string } } };

/** What the client's gameflow session says about the queue; `rift` is null when it did not answer. */
export function queueKind(flow: Gameflow | null | undefined): { rift: boolean | null; swiftplay: boolean } {
  const queue = flow?.gameData?.queue;
  if (!queue) return { rift: null, swiftplay: false };
  const elsewhere = OFF_RIFT.test(queue.gameMode || "") || Boolean(queue.mapId && queue.mapId > 0 && queue.mapId !== 11);
  return { rift: !elsewhere, swiftplay: /swift/i.test(queue.gameMode || "") || queue.id === 480 };
}

/** Data Dragon's key for Smite (summoner.json SummonerSmite): a player who takes it is the jungler. */
const SMITE_KEY = 11;
export const takesSmite = (member: { spell1Id?: number; spell2Id?: number } | null | undefined) => member?.spell1Id === SMITE_KEY || member?.spell2Id === SMITE_KEY;

type PickMember = { cellId?: number; championId?: number };
type PickAction = { actorCellId?: number; type?: string; completed?: boolean; isInProgress?: boolean };
/** The champion shown for a player is final: during their own pick turn the client already shows the one they hover. */
export const lockedIn = (member: PickMember | null | undefined, actions: readonly PickAction[]) => Boolean(member?.championId)
  && !actions.some((action) => action.actorCellId === member!.cellId && action.type === "pick" && action.isInProgress && !action.completed);
