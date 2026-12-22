import { ensureResearchLoaded, mainRoleFor } from "@/lib/build-research";
import { ensureRouteChoicesLoaded, rankRoutes, routeChoice, routeFeatures, type RankedRoute } from "@/lib/build-routes";
import { championByNumericKey, championEntry, loadChampionIndex, type ChampionIndex } from "@/lib/champion-data";
import { lockedIn, poolRole, queueKind, readPool, swiftplayRole, takesSmite, writePool, type Gameflow, type Lobby, type PoolEntry } from "@/lib/champion-pool";
import { championTraits, isTank, type CcKind } from "@/lib/champion-traits";
import { championBase, loadEnemyStatsData, type EnemyStatsData } from "@/lib/enemy-stats";
import { lcuJson } from "@/lib/lcu";
import { requestStolenUlts, stolenUltsView, type StolenUlts } from "@/lib/stolen-ults";
import { ensureJunglePlansLoaded, junglePlanState, requestJunglePlan, storedJunglePlan, type JungleMode, type JunglePlan, type Team } from "@/lib/jungle-plan";
import { getItemCatalog, routeChampion, routeItem } from "@/lib/live-game";
import { ensureLoadoutsLoaded, loadoutJobState, requestLoadout, storedLoadout, type StoredLoadout } from "@/lib/loadout-research";
import { ensureMatchupsLoaded, matchupJobState, requestMatchups, storedMatchups } from "@/lib/matchup-research";
import { championKey } from "@/lib/memory-store";
import { isMetaRole, majorMinor, metaBuildFor, type MetaRole } from "@/lib/meta-builds";
import { rankPicks, type LaneKit, type PickAlly, type PickCandidate, type PickSuggestion } from "@/lib/pick-advisor";
import { getPlayerBrief, getProfile } from "@/lib/player-profile";
import { researchQueue, type ResearchState } from "@/lib/research-queue";
import { guessTeamRoles, laneOdds, lanePairs, likeliestRole, loadRoleRates, roleOdds, ROLES } from "@/lib/role-rates";

// Champ select pick helper: the player's champion pool, the League client's live champ select (/lol-champ-select/v1/session:
// own assigned role, both teams' locked picks, bans; Riot hides enemy roles, so lib/role-rates.ts guesses them), and the
// pool ranked for the player's role by lib/pick-advisor.ts. Read-only: it never hovers, bans or locks anything.

export { readPool, type PoolEntry, type ResearchState };

/** `team` 1 = blue side (ORDER), 2 = red side (CHAOS); spell ids are Data Dragon summoner keys (11 = Smite). */
type Member = { cellId?: number; championId?: number; championPickIntent?: number; assignedPosition?: string; team?: number; spell1Id?: number; spell2Id?: number };
type Action = { actorCellId?: number; championId?: number; completed?: boolean; isInProgress?: boolean; type?: string };
type Session = {
  localPlayerCellId?: number;
  myTeam?: Member[];
  theirTeam?: Member[];
  actions?: Action[][];
  bans?: { myTeamBans?: number[]; theirTeamBans?: number[] };
  timer?: { phase?: string };
};
/**
 * How long a champion outside the pool has to stay hovered before it is researched: the panel polls every 3s, and flicking
 * through champions would otherwise start an AI call for each one.
 */
const HOVER_MS = 6_000;
const hovered: { champion: string | null; since: number } = ((globalThis as { __riftLensHoverV1?: { champion: string | null; since: number } }).__riftLensHoverV1 ??= { champion: null, since: 0 });

export type ChampSelectView = {
  active: boolean;
  queue: { id: number | null; label: string; draft: boolean } | null;
  myRole: MetaRole | null;
  myTurn: boolean;
  /** Locked champion, else the one being hovered. */
  myChampion: string | null;
  myLocked: boolean;
  allies: Array<{ champion: string | null; role: MetaRole | null; locked: boolean }>;
  /** Each enemy's role from the whole-team guess; `alt` = the next likeliest when it is not clear (below 60%). */
  enemies: Array<{ champion: string; role: MetaRole; chance: number; alt: MetaRole | null }>;
  /** The likeliest enemy line-ups of the player's lane (bot lane: the ADC + support pair), best first. */
  laneGuess: Array<{ champions: string[]; chance: number }>;
  bans: string[];
  pool: PoolEntry[];
  poolSource: "saved" | "history" | "empty";
  /** For the player's role (every pool role when no role is assigned). */
  suggestions: Array<PickSuggestion & { role: MetaRole; research: ResearchState }>;
  /** Runes and summoner spells for the champion you locked or hover (lib/loadout-research.ts). */
  loadout: { champion: string; role: MetaRole; research: ResearchState; entry: StoredLoadout | null } | null;
  /**
   * The ways to build your champion when it has more than one (lib/build-routes.ts), scored for this champ select, and
   * the one you picked (null: the recommended one is used). Null for a champion with one route.
   */
  routes: { champion: string; options: RankedRoute[]; chosen: string | null } | null;
  /**
   * The opening plan when you are the jungler (assigned jungle, or Smite taken): researched per champion and mode
   * (lib/jungle-plan.ts); `team` says which side of the map each camp is on. Null otherwise.
   */
  jungle: { champion: string; mode: JungleMode; team: Team | null; research: ResearchState; plan: JunglePlan | null } | null;
  /** Your champion's ultimate takes an enemy's (lib/stolen-ults.ts): the picked enemies' ultimates, best first. Else null. */
  stolenUlts: StolenUlts | null;
  note: string | null;
  /** Why no research runs right now (AI provider signed out, usage limit reached), or null. */
  researchIssue: string | null;
  patch: string | null;
  /** Data Dragon version and champion name → Data Dragon id, for champion images. */
  version: string;
  imageIds: Record<string, string>;
  champions?: string[];
};

// ---------------------------------------------------------------------------
// The pool
// ---------------------------------------------------------------------------

/** Canonical names, standard roles, no duplicates; at most 12 champions. Throws on an unknown champion. */
export async function savePool(input: unknown): Promise<PoolEntry[]> {
  const catalog = await getItemCatalog();
  const index = await loadChampionIndex(catalog.version);
  if (!index.size) throw new Error("Riot's champion list is unavailable right now; try again shortly.");
  const rows = Array.isArray(input) ? input : [];
  const pool: PoolEntry[] = [];
  for (const row of rows.slice(0, 12)) {
    const entry = championEntry(index, String((row as PoolEntry)?.champion || ""));
    if (!entry) throw new Error(`Unknown champion "${String((row as PoolEntry)?.champion || "").slice(0, 40)}".`);
    const roles = [...new Set(((row as PoolEntry).roles || []).filter(isMetaRole))];
    if (!roles.length || pool.some((existing) => existing.champion === entry.name)) continue;
    pool.push({ champion: entry.name, roles });
  }
  await writePool(pool);
  // Champions taken out of the pool are no longer researched; the view that follows asks for the ones in it.
  researchQueue.dropAhead();
  return pool;
}

/** No saved pool yet: the champions the player has 3+ games on, each in its likeliest role. */
async function poolFromHistory(index: ChampionIndex): Promise<PoolEntry[]> {
  const [profile, rates] = await Promise.all([getProfile().catch(() => null), loadRoleRates()]);
  return (profile?.champions || [])
    .filter((entry) => entry.games >= 3)
    .sort((a, b) => b.games - a.games)
    .slice(0, 6)
    .flatMap((entry) => {
      const champion = championEntry(index, entry.champion);
      return champion ? [{ champion: champion.name, roles: [likeliestRole(roleOdds(champion, rates)).role] }] : [];
    });
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

const QUEUE_LABELS: Record<number, string> = { 400: "Normal Draft", 420: "Ranked Solo/Duo", 440: "Ranked Flex", 430: "Blind Pick", 480: "Swiftplay", 490: "Quickplay" };

/**
 * A made-up ranked champ select (/live?champselect=mock): you are bot lane on your pick turn, an ally support and top have
 * picked, the enemy has Ezreal, Thresh and Ahri locked. Real pool, real matchup data; only the client's answer is fake.
 */
const MOCK_SESSION: Session = {
  localPlayerCellId: 3,
  myTeam: [
    { cellId: 0, championId: 122, assignedPosition: "top" }, { cellId: 1, championPickIntent: 64, assignedPosition: "jungle" },
    { cellId: 2, championId: 0, assignedPosition: "middle" }, { cellId: 3, championPickIntent: 51, assignedPosition: "bottom", team: 1 },
    { cellId: 4, championId: 117, assignedPosition: "utility" },
  ],
  theirTeam: [{ cellId: 5, championId: 81 }, { cellId: 6, championId: 412 }, { cellId: 7, championId: 103 }, { cellId: 8 }, { cellId: 9 }],
  actions: [[{ actorCellId: 3, type: "pick", isInProgress: true, completed: false }]],
  bans: { myTeamBans: [222], theirTeamBans: [119] },
};
const MOCK_FLOW: Gameflow = { gameData: { queue: { id: 420 } } };

/** `mockChampion`: the champion you hover in the made-up champ select (in its usual role), instead of Caitlyn bot. */
export async function champSelectView(options: { withChampions?: boolean; mock?: boolean; mockChampion?: string | null } = {}): Promise<ChampSelectView> {
  const catalog = await getItemCatalog();
  const index = await loadChampionIndex(catalog.version);
  await Promise.all([ensureMatchupsLoaded(), ensureLoadoutsLoaded(), ensureJunglePlansLoaded(), ensureResearchLoaded(), loadRoleRates()]);
  const saved = await readPool();
  const pool = saved?.champions.length ? saved.champions : await poolFromHistory(index);
  const poolSource: ChampSelectView["poolSource"] = saved?.champions.length ? "saved" : pool.length ? "history" : "empty";
  const base: ChampSelectView = {
    active: false, queue: null, myRole: null, myTurn: false, myChampion: null, myLocked: false, allies: [], enemies: [], laneGuess: [], bans: [],
    pool, poolSource, suggestions: [], loadout: null, routes: null, jungle: null, stolenUlts: null, note: null, researchIssue: options.mock ? null : researchQueue.paused(), patch: majorMinor(catalog.version) || null, version: catalog.version, imageIds: {},
    ...(options.withChampions ? { champions: [...new Set([...index.values()].map((entry) => entry.name))].sort() } : {}),
  };
  const mockEntry = options.mock && options.mockChampion ? championEntry(index, options.mockChampion) : null;
  const mockSession: Session = mockEntry ? {
    ...MOCK_SESSION,
    myTeam: MOCK_SESSION.myTeam!.map((member) => member.cellId === MOCK_SESSION.localPlayerCellId
      ? { ...member, championPickIntent: Number(mockEntry.key), assignedPosition: mainRoleFor(mockEntry.name, mockEntry).toLowerCase() }
      : member.assignedPosition === mainRoleFor(mockEntry.name, mockEntry).toLowerCase() ? { ...member, assignedPosition: "bottom" } : member),
  } : MOCK_SESSION;
  const [session, flow]: [Session | null, Gameflow | null] = options.mock ? [mockSession, MOCK_FLOW]
    : await Promise.all([lcuJson<Session>("/lol-champ-select/v1/session", 1500), lcuJson<Gameflow>("/lol-gameflow/v1/session", 1500)]);
  const { rift, swiftplay } = queueKind(flow);
  if (!session?.myTeam?.length) {
    // Research ahead of time (once per patch; lib/research-queue.ts runs a few at a time and lets a champ select go first):
    // a champ select is shorter than a few researches, so data started there arrived after the pick. A guessed pool: its
    // 4 most played only.
    if (!options.mock) for (const entry of pool.slice(0, poolSource === "saved" ? pool.length : 4)) {
      for (const role of entry.roles) { requestMatchups(entry.champion, role, catalog.version); requestLoadout(entry.champion, role, catalog.version); }
      // Junglers: the opening plan for both ranked and Swiftplay, ready before the pick.
      if (entry.roles.includes("JUNGLE")) for (const mode of ["ranked", "swiftplay"] as const) requestJunglePlan(entry.champion, mode, catalog.version);
    }
    return withImages(base, index);
  }
  // ARAM, Arena…: no roles to pick for and no Summoner's Rift research to start.
  if (rift === false) return withImages(base, index);
  // A made-up champ select, or one whose queue the client did not name yet, never starts research.
  const research = !options.mock && rift === true;
  if (!options.mock) researchQueue.saw("champSelect");

  const name = (id: number | undefined) => (id && id > 0 ? championByNumericKey(index, id)?.name : null) || null;
  const me = session.myTeam.find((member) => member.cellId === session.localPlayerCellId) || null;
  const assigned = (me?.assignedPosition || "").toUpperCase();
  const myRole = isMetaRole(assigned) ? assigned : null;
  const queueId = flow?.gameData?.queue?.id ?? null;
  const queue = { id: queueId, label: (queueId !== null && QUEUE_LABELS[queueId]) || flow?.gameData?.queue?.description || "Champ select", draft: myRole !== null };
  const actions = (session.actions || []).flat();
  const myTurn = actions.some((action) => action.actorCellId === session.localPlayerCellId && action.type === "pick" && action.isInProgress && !action.completed);
  const bans = [...new Set([
    ...(session.bans?.myTeamBans || []), ...(session.bans?.theirTeamBans || []),
    ...actions.filter((action) => action.type === "ban" && action.completed).map((action) => action.championId || 0),
  ].map(name).filter((entry): entry is string => Boolean(entry)))];

  const allies = session.myTeam.filter((member) => member !== me).map((member) => {
    const role = (member.assignedPosition || "").toUpperCase();
    return { champion: name(member.championId) || name(member.championPickIntent), role: isMetaRole(role) ? role : null, locked: lockedIn(member, actions) };
  });
  const myLocked = lockedIn(me, actions);
  const enemyNames = (session.theirTeam || []).map((member) => name(member.championId)).filter((entry): entry is string => Boolean(entry));
  const rates = await loadRoleRates();
  // Each champion's own role odds go to the ranking (it solves the lane pairing itself); the whole-team guess is shown.
  const priors = enemyNames.map((champion) => roleOdds(championEntry(index, champion)!, rates));
  const teamOdds = guessTeamRoles(priors);
  const stats = await Promise.race([loadEnemyStatsData(catalog.version), new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000))]);
  const enemies = enemyNames.map((champion, at) => ({ champion, odds: priors[at], kit: laneKit(champion, index, stats) }));
  const shownEnemies = enemyNames.map((champion, at) => {
    const [first, second] = [...ROLES].sort((a, b) => teamOdds[at][b] - teamOdds[at][a]);
    const chance = teamOdds[at][first];
    return { champion, role: first, chance: Math.round(chance * 100) / 100, alt: chance < 0.6 ? second : null };
  });

  const taken = new Set([...bans, ...enemyNames, ...allies.filter((ally) => ally.locked).map((ally) => ally.champion || "")].map(championKey));
  const profile = await getProfile().catch(() => null);
  const record = (champion: string) => {
    const entry = profile?.champions.find((row) => championKey(row.champion) === championKey(champion));
    return entry ? { games: entry.games, wins: entry.wins } : null;
  };
  const traitsOf = (champion: string) => { const traits = championTraits(champion, index); return { damage: traits.damage, tank: isTank(traits) }; };
  const pickAllies: PickAlly[] = allies.flatMap((ally) => ally.champion ? [{ champion: ally.champion, ...traitsOf(ally.champion) }] : []);

  // Assigned role: the pool champions that play it. No role (blind / Swiftplay): every pool champion in its first role.
  const lineup = pool.flatMap((entry) => myRole ? (entry.roles.includes(myRole) ? [{ champion: entry.champion, role: myRole }] : []) : [{ champion: entry.champion, role: entry.roles[0] }]);
  const suggestions: ChampSelectView["suggestions"] = [];
  for (const role of ROLES) {
    const group = lineup.filter((entry) => entry.role === role && !taken.has(championKey(entry.champion)));
    if (!group.length) continue;
    if (research) for (const entry of group) requestMatchups(entry.champion, role, catalog.version, myLocked ? "ahead" : "lane");
    const candidates: PickCandidate[] = group.map((entry) => {
      const stored = storedMatchups(entry.champion, role);
      return { champion: entry.champion, ...traitsOf(entry.champion), kit: laneKit(entry.champion, index, stats), overallWinRate: stored?.overallWinRate ?? null, matchups: stored?.matchups ?? null, record: record(entry.champion) };
    });
    for (const suggestion of rankPicks({ role, candidates, enemies, allies: pickAllies })) {
      suggestions.push({ ...suggestion, role, research: matchupJobState(suggestion.champion, role, catalog.version) });
    }
  }
  if (!myRole) suggestions.sort((a, b) => b.score - a.score);

  const note = !pool.length ? "Add the champions you play to get pick suggestions."
    : !myRole ? "No assigned role here (blind pick or Swiftplay): ranked by this patch and your own games, plus any enemy picks."
    : !lineup.length ? `None of your pool champions is set for ${myRole.toLowerCase()}.`
    : !enemies.length ? "No enemy picks yet: ranked by this patch, your games and your team. Updates as they lock in."
    : null;
  // Runes and spells for the champion you have locked or hover: the role chosen for it in the Swiftplay lobby, else your
  // assigned role, else jungle with Smite, else its role in your pool, else its usual role.
  const myChampion = name(me?.championId) || name(me?.championPickIntent);
  const lobby = swiftplay && !options.mock ? await lcuJson<Lobby>("/lol-lobby/v2/lobby", 1500) : null;
  const setRole = swiftplayRole(lobby, me?.championId || me?.championPickIntent) || myRole;
  if (!options.mock && hovered.champion !== myChampion) { hovered.champion = myChampion; hovered.since = Date.now(); }
  const wanted = research && myChampion !== null && (myLocked || pool.some((entry) => entry.champion === myChampion) || Date.now() - hovered.since >= HOVER_MS);
  if (research && myChampion) researchQueue.pick(myChampion);
  let loadout: ChampSelectView["loadout"] = null;
  if (myChampion) {
    const role = setRole || (takesSmite(me) ? "JUNGLE" : null) || poolRole(pool, myChampion) || mainRoleFor(myChampion, championEntry(index, myChampion));
    if (wanted) requestLoadout(myChampion, role, catalog.version, "now");
    loadout = { champion: myChampion, role, research: loadoutJobState(myChampion, role, catalog.version), entry: storedLoadout(myChampion, role) };
  }
  // Build routes for your champion, scored against the picks so far (enemy roles do not matter here: the whole team).
  let routes: ChampSelectView["routes"] = null;
  const top = myChampion && loadout ? metaBuildFor(myChampion, loadout.role, catalog.version) : null;
  if (myChampion && top?.routes?.length) {
    await ensureRouteChoicesLoaded();
    const brief = await getPlayerBrief(myChampion, enemyNames, null).catch(() => null);
    const options = rankRoutes({
      routes: routeFeatures(top, (item) => routeItem(catalog, item)), enemies: enemyNames.map((champion) => routeChampion(champion, index)),
      allies: allies.flatMap((ally) => ally.champion ? [routeChampion(ally.champion, index)] : []), usualBuild: brief?.usualBuild || null,
    });
    const chosen = routeChoice(myChampion);
    routes = { champion: myChampion, options, chosen: chosen && options.some((option) => option.id === chosen) ? chosen : null };
  }
  // The jungler's opening plan: this mode's, your side of the map.
  let jungle: ChampSelectView["jungle"] = null;
  if (myChampion && (setRole === "JUNGLE" || takesSmite(me))) {
    const mode: JungleMode = swiftplay ? "swiftplay" : "ranked";
    if (wanted) requestJunglePlan(myChampion, mode, catalog.version, "now");
    jungle = {
      champion: myChampion, mode, team: me?.team === 1 ? "ORDER" : me?.team === 2 ? "CHAOS" : null,
      research: junglePlanState(myChampion, mode, catalog.version), plan: storedJunglePlan(myChampion, mode),
    };
  }
  // Enemy ultimates to take. Looked up once the whole enemy team is known, so one AI call covers all five.
  let stolenUlts: StolenUlts | null = null;
  if (myChampion && enemyNames.length) {
    if (wanted && enemyNames.length === 5) await requestStolenUlts(myChampion, enemyNames, catalog.version, index);
    stolenUlts = await stolenUltsView(myChampion, enemyNames, catalog.version, index).catch(() => null);
  }
  return withImages({
    ...base, active: true, queue, myRole, myTurn, myChampion, myLocked, allies,
    enemies: shownEnemies, bans, suggestions, loadout, routes, jungle, stolenUlts, note,
    laneGuess: myRole && enemyNames.length ? lanePairs(laneOdds(priors, myRole === "BOTTOM" || myRole === "UTILITY" ? ["BOTTOM", "UTILITY"] : [myRole]))
      .filter((lane) => lane.members.length && lane.chance >= 0.05).slice(0, 3)
      .map((lane) => ({ champions: lane.members.map((at) => enemyNames[at]), chance: Math.round(lane.chance * 100) / 100 })) : [],
  }, index);
}

const HARD_CC: CcKind[] = ["stun", "root", "charm", "taunt", "fear", "sleep", "polymorph", "knockup", "suppress", "pull"];

/** Lane kit from Riot data: attack range (Data Dragon), longest damaging spell, hard crowd control, a dash or high mobility. */
function laneKit(champion: string, index: ChampionIndex, stats: EnemyStatsData | null): LaneKit {
  const traits = championTraits(champion, index);
  return {
    range: (stats && championBase(stats, champion)?.attackRange) || null,
    reach: traits.pokeRange || null,
    hardCc: traits.ccKinds.some((kind) => HARD_CC.includes(kind)),
    mobile: traits.dashes > 0 || traits.ratings.mobility >= 2,
  };
}

/** Image ids for every champion the view names (and the autocomplete list). */
function withImages(view: ChampSelectView, index: ChampionIndex): ChampSelectView {
  const names = [
    ...view.pool.map((entry) => entry.champion), ...view.suggestions.map((entry) => entry.champion), ...view.enemies.map((entry) => entry.champion),
    ...view.allies.map((entry) => entry.champion || ""), ...view.bans, ...view.laneGuess.flatMap((lane) => lane.champions), ...(view.myChampion ? [view.myChampion] : []), ...(view.champions || []),
  ];
  const imageIds: Record<string, string> = {};
  for (const name of names) { const entry = name ? championEntry(index, name) : null; if (entry) imageIds[entry.name] = entry.id; }
  return { ...view, imageIds };
}
