import { readdir } from "node:fs/promises";
import path from "node:path";

import type { AiProblem } from "@/lib/ai-failure";
import { aiProvider } from "@/lib/ai-runner";
import { readJson, writeJsonAtomic } from "@/lib/memory-store";
import { majorMinor } from "@/lib/meta-builds";
import { patchFreshness, researchDue, sitePatch } from "@/lib/research-answer";

// One queue for every background web research (runes, matchups, jungle openings; the build research counts toward the
// same limit), because each one is an AI call on the player's own subscription and a champ select lasts a few minutes:
//  - the champion being picked goes first, then the lane matchups the open champ select ranks by, then the rest of the pool;
//  - pool research done ahead of time waits while a champ select is open and runs one at a time during a game;
//  - when the provider itself fails (signed out, usage limit) the whole queue pauses instead of failing job by job, no
//    champion's three tries are used up, and switching the provider in the settings resumes it at once.

export type ResearchPriority = "now" | "lane" | "ahead";
export type ResearchState = "researching" | "queued" | "failed" | "fresh" | "stale" | "missing";
const ORDER: ResearchPriority[] = ["now", "lane", "ahead"];
/** Research running at once (any kind) up to which a job of this priority still starts. */
const LIMIT: Record<ResearchPriority, number> = { now: 4, lane: 3, ahead: 2 };
const MAX_FAILURES_PER_PATCH = 3;
const BACKOFF_MS = 30 * 60_000;
const RIOT_RETRY_MS = 2 * 60_000;
/** First pause after a provider failure, doubled while it keeps failing. Asking a signed-out CLI costs nothing, so it is short. */
const PAUSE_MS: Record<"setup" | "limit", [first: number, longest: number]> = { setup: [60_000, 10 * 60_000], limit: [15 * 60_000, 60 * 60_000] };
const PROVIDER_CHECK_MS = 2_000;
/** A champ select or game counts as over this long after the last poll that saw it. */
const SEEN_MS = 15_000;

export type ResearchJobSpec = { id: string; champion: string; patch: string; label: string; run: () => Promise<void> };
type Job = ResearchJobSpec & { priority: ResearchPriority; ahead: boolean };
type Failure = { retryAt: number; count: number; patch: string; provider: string | null; reason: string };
type Pause = { until: number; reason: string; provider: string | null; length: number };

/** The kind of provider failure an error carries (CodexRunError.problem). */
export const problemOf = (error: unknown): AiProblem | null => (error as { problem?: AiProblem } | null)?.problem ?? null;

export function createResearchQueue(deps: { provider: () => Promise<string>; now?: () => number }) {
  const now = deps.now || Date.now;
  let queue: Job[] = [];
  const running = new Map<string, Promise<void>>();
  /** Research started elsewhere (lib/build-research.ts) that shares the limit. */
  const external = new Set<Promise<unknown>>();
  const failures = new Map<string, Failure>();
  const seen = { champSelect: -Infinity, game: -Infinity };
  let provider: string | null = null;
  let checkedAt = -Infinity;
  let pause: Pause | null = null;

  /** Why nothing runs right now, or null. */
  const paused = () => pause && now() < pause.until ? pause.reason : null;

  /** Follows the provider setting: a pause or a failure of the old provider says nothing about the new one. */
  async function followProvider() {
    if (now() - checkedAt < PROVIDER_CHECK_MS) return;
    checkedAt = now();
    const current = await deps.provider().catch(() => provider);
    if (current === provider) return;
    provider = current;
    if (pause && pause.provider !== provider) pause = null;
    for (const [id, failure] of failures) if (failure.provider !== provider) failures.delete(id);
    pump();
  }

  /** Records a provider failure (signed out, usage limit); false when the error is about something else. */
  function reportProblem(error: unknown): boolean {
    const problem = problemOf(error);
    if (problem !== "setup" && problem !== "limit") return false;
    const [first, longest] = PAUSE_MS[problem];
    // Jobs that were already running fail for the same reason: they do not lengthen the pause.
    if (paused()) return true;
    const length = pause ? Math.min(longest, Math.max(first, pause.length * 2)) : first;
    pause = { until: now() + length, reason: error instanceof Error ? error.message : "The AI provider is unavailable.", provider, length };
    return true;
  }

  const limitOf = (priority: ResearchPriority) => priority !== "ahead" ? LIMIT[priority]
    : now() - seen.champSelect < SEEN_MS ? 0 : now() - seen.game < SEEN_MS ? 1 : LIMIT.ahead;

  function insert(job: Job, front = false) {
    const rank = ORDER.indexOf(job.priority);
    const at = queue.findIndex((other) => front ? ORDER.indexOf(other.priority) >= rank : ORDER.indexOf(other.priority) > rank);
    queue.splice(at < 0 ? queue.length : at, 0, job);
  }

  function pump() {
    void followProvider();
    while (queue.length && !paused() && running.size + external.size < limitOf(queue[0].priority)) start(queue.shift()!);
  }

  function start(job: Job) {
    const asked = provider;
    const work = Promise.resolve().then(job.run).then(() => { failures.delete(job.id); pause = null; }, (error: unknown) => {
      const reason = error instanceof Error ? error.message : "Research failed.";
      console.warn(`[rift-lens] ${job.label} failed: ${reason}`);
      // Switched provider meanwhile: the new one gets its own try.
      if (asked !== null && asked !== provider) { insert(job, true); return; }
      // The provider's own trouble: the job waits for the pause to end.
      if (reportProblem(error)) { insert(job, true); return; }
      const previous = failures.get(job.id);
      const counted = previous?.patch === job.patch ? previous.count : 0;
      const riot = problemOf(error) === "data";
      failures.set(job.id, { retryAt: now() + (riot ? RIOT_RETRY_MS : BACKOFF_MS), count: riot ? counted : counted + 1, patch: job.patch, provider, reason });
    }).finally(() => { running.delete(job.id); pump(); });
    running.set(job.id, work);
  }

  const failureOf = (id: string, patch: string) => { const failure = failures.get(id); return failure?.patch === patch ? failure : null; };

  return {
    pump, paused, reportProblem,
    /** Queues a research once; asking again for a queued one can only move it forward. Not while it failed recently or 3 times on this patch. */
    request(spec: ResearchJobSpec, priority: ResearchPriority) {
      const queued = queue.find((job) => job.id === spec.id);
      const failure = failureOf(spec.id, spec.patch);
      if (queued) {
        queued.ahead ||= priority === "ahead";
        if (ORDER.indexOf(priority) < ORDER.indexOf(queued.priority)) {
          queue = queue.filter((job) => job !== queued);
          insert({ ...queued, priority });
        }
      } else if (!running.has(spec.id) && !(failure && (failure.count >= MAX_FAILURES_PER_PATCH || now() < failure.retryAt))) {
        insert({ ...spec, priority, ahead: priority === "ahead" });
      }
      pump();
    },
    status(id: string, patch: string): "researching" | "queued" | "failed" | null {
      if (running.has(id)) return "researching";
      if (queue.some((job) => job.id === id)) return paused() ? "failed" : "queued";
      return failureOf(id, patch) ? "failed" : null;
    },
    /** The player now picks `champion`: what waits for a champion they only looked at is dropped (or goes back to the pool's turn). */
    pick(champion: string) {
      const left = queue.filter((job) => job.priority === "now" && job.champion !== champion);
      if (!left.length) return;
      queue = queue.filter((job) => !left.includes(job));
      for (const job of left) if (job.ahead) insert({ ...job, priority: "ahead" });
    },
    /** Forgets the waiting pool research (the pool changed; the next poll asks for the new pool's). */
    dropAhead() { queue = queue.filter((job) => job.priority !== "ahead"); },
    /** A poll saw a champ select or a game. */
    saw(what: "champSelect" | "game") { seen[what] = now(); },
    /** Counts a research that runs outside this queue toward the limit until it settles. */
    track(work: Promise<unknown>) {
      external.add(work);
      const done = () => { external.delete(work); pump(); };
      // It came back with an answer: the provider works again.
      work.then(() => { pause = null; done(); }, done);
    },
    waiting: () => queue.map((job) => job.id),
    running: () => [...running.keys()],
    /** Resolves when the research running now has settled (tests). */
    settled: async () => { await Promise.all([...running.values()]); },
  };
}
export type ResearchQueue = ReturnType<typeof createResearchQueue>;

// On globalThis: `next dev` reloads and separately bundled routes share the one queue.
const shared = globalThis as typeof globalThis & { __riftLensResearchQueueV1?: ResearchQueue; __riftLensResearchStoresV1?: Map<string, StoreState> };
export const researchQueue: ResearchQueue = shared.__riftLensResearchQueueV1 ??= createResearchQueue({ provider: aiProvider });

// ---------------------------------------------------------------------------
// Stored answers: <memory>/<kind>/<name>.json, mirrored in memory
// ---------------------------------------------------------------------------

type Entry = { researchedOn: string; researchedAt: string; patch: string };
type StoreState = { stored: Map<string, unknown>; loading: Promise<void> | null; loaded: boolean };

/** One kind of research, stored per target (champion + role, champion + mode) and researched once per patch. */
export function createResearchStore<T extends Entry, Target extends { champion: string }>(spec: {
  /** Folder name; also the kind in job ids and log lines. */
  kind: string;
  dir: () => string;
  /** File name without ".json"; the key of a target. */
  keyOf: (target: Target) => string;
  /** The target a stored file is for; null when it is not a usable file of this kind. */
  targetOf: (stored: Partial<T>) => Target | null;
  /** One AI call and its checks; throws when the answer is not usable. */
  research: (target: Target) => Promise<T>;
  queue?: ResearchQueue;
}) {
  const queue = spec.queue || researchQueue;
  const stores = shared.__riftLensResearchStoresV1 ??= new Map();
  const state = stores.get(spec.kind) || { stored: new Map(), loading: null, loaded: false };
  stores.set(spec.kind, state);
  const stored = state.stored as Map<string, T>;
  const idOf = (target: Target) => `${spec.kind}:${spec.keyOf(target)}`;

  async function load() {
    for (const name of (await readdir(spec.dir()).catch(() => [] as string[])).filter((entry) => entry.endsWith(".json"))) {
      const entry = await readJson<T>(path.join(spec.dir(), name));
      const target = entry && spec.targetOf(entry);
      if (target && !stored.has(spec.keyOf(target))) stored.set(spec.keyOf(target), entry);
    }
    state.loaded = true;
  }
  /** Reads the stored answers once per server process. */
  const ensureLoaded = () => state.loading ??= load().catch(() => { state.loading = null; });
  const get = (target: Target) => stored.get(spec.keyOf(target)) || null;

  /** Queues a research unless this patch's answer exists. Never waits. */
  function request(target: Target, version: string, priority: ResearchPriority = "ahead") {
    // Before the stored answers are read, everything would look missing and be researched again.
    if (!state.loaded) { void ensureLoaded().then(() => { if (state.loaded) request(target, version, priority); }); return; }
    if (!researchDue(get(target), version)) return;
    queue.request({
      id: idOf(target), champion: target.champion, patch: majorMinor(version) || version, label: `${spec.kind} ${spec.keyOf(target)}`,
      run: async () => {
        const entry = await spec.research(target);
        await writeJsonAtomic(path.join(spec.dir(), `${spec.keyOf(target)}.json`), entry);
        stored.set(spec.keyOf(target), entry);
      },
    }, priority);
  }

  /** "stale": there is an answer, but its numbers are from an older patch (whether or not a newer research failed). */
  function jobState(target: Target, version: string): ResearchState {
    const job = queue.status(idOf(target), majorMinor(version) || version);
    if (job === "researching" || job === "queued") return job;
    const entry = get(target);
    if (!entry) return job || "missing";
    const old = majorMinor(entry.researchedOn) !== majorMinor(version) || (sitePatch(entry.patch) !== null && patchFreshness(entry.patch, version) !== "current");
    return old ? "stale" : "fresh";
  }

  return { ensureLoaded, get, request, state: jobState };
}
