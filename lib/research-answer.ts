import { championKey } from "@/lib/memory-store";
import { majorMinor } from "@/lib/meta-builds";

// Checks every web research answer needs, shared by lib/build-research.ts, loadout-research.ts, matchup-research.ts and
// jungle-plan.ts: which patch the data is from, whether it is about the champion asked for, and web text made safe to show.

export type PatchFreshness = "current" | "previous" | "stale";
export type ResearchSource = { url: string; site: string; read: string };

/**
 * The patch a site names, as Data Dragon numbers it: Riot calls patches by year (26.24) while Data Dragon counts seasons
 * (16.24), and sites use either. Null when there is no major.minor.
 */
export function sitePatch(value: unknown): string | null {
  const patch = majorMinor(typeof value === "string" ? value : "");
  if (!patch) return null;
  const [major, minor] = patch.split(".").map(Number);
  return major >= 25 ? `${major - 10}.${minor}` : patch;
}

/** "current" = same major.minor as Data Dragon; "previous" = one patch behind (sites often lag a day); else "stale". */
export function patchFreshness(dataPatch: string | null | undefined, dataDragonVersion: string): PatchFreshness {
  const data = sitePatch(dataPatch);
  const current = majorMinor(dataDragonVersion);
  if (!data || !current) return "stale";
  if (data === current) return "current";
  const [dataMajor, dataMinor] = data.split(".").map(Number);
  const [major, minor] = current.split(".").map(Number);
  if (dataMajor === major && dataMinor === minor - 1) return "previous";
  if (minor === 1 && dataMajor === major - 1) return "previous";
  return "stale";
}

/** An answer from the first days of a patch often still holds the previous patch's numbers: looked up again after this long. */
const RECHECK_PREVIOUS_MS = 4 * 24 * 3600_000;

/** Whether data researched on `researchedOn` with a site's `patch` needs (another) research on Data Dragon `version`. */
export function researchDue(entry: { researchedOn?: string; researchedAt?: string; patch: string } | null | undefined, version: string, now = Date.now()) {
  if (!entry || majorMinor(entry.researchedOn) !== majorMinor(version)) return true;
  return patchFreshness(entry.patch, version) === "previous" && now - Date.parse(entry.researchedAt || "") > RECHECK_PREVIOUS_MS;
}

/** Same champion, allowing a site's short name ("Nunu" for "Nunu & Willump"); a missing name counts as another one. */
export function sameChampion(answered: unknown, asked: string) {
  const [a, b] = [championKey(typeof answered === "string" ? answered : ""), championKey(asked)];
  if (a === b) return Boolean(a);
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return short.length >= 4 && long.startsWith(short);
}

/** Web-derived text is display data only: control characters stripped, clipped at a word. Null when nothing is left. */
export function displayText(value: unknown, max: number) {
  if (typeof value !== "string") return null;
  const cleaned = [...value].map((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 ? " " : char).join("").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= max) return cleaned;
  const cut = cleaned.slice(0, max - 1);
  const word = cut.lastIndexOf(" ");
  return `${(word > max * 0.6 ? cut.slice(0, word) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/** The answer's http(s) sources, at most 6. */
export function webSources(value: unknown): ResearchSource[] {
  return (Array.isArray(value) ? value as Array<Partial<ResearchSource> | null> : []).flatMap((source) =>
    typeof source?.url === "string" && /^https?:\/\//.test(source.url)
      ? [{ url: source.url.slice(0, 300), site: displayText(source.site, 40) || "", read: displayText(source.read, 160) || "" }] : []).slice(0, 6);
}
