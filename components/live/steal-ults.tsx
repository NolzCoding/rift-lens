"use client";

import { useState } from "react";
import { ChevronDown, Link2 } from "lucide-react";

import type { StolenUlt, StolenUlts } from "@/lib/stolen-ults";

const rating = (score: number) => score >= 8 ? { word: "Great", tone: "great" } : score >= 6 ? { word: "Good", tone: "good" } : score >= 4 ? { word: "OK", tone: "ok" } : { word: "Skip", tone: "skip" };
const RESEARCH_NOTE: Record<string, string> = {
  researching: "ranking them…", queued: "ranking them soon…", failed: "could not rank them right now", missing: "not ranked yet",
};

function Portrait({ ult, version, size, dead }: { ult: StolenUlt; version: string; size: number; dead: boolean }) {
  return <img className={`su-portrait${dead ? " is-dead" : ""}`} src={`https://ddragon.leagueoflegends.com/cdn/${version}/img/champion/${ult.image}.png`} alt={ult.champion} title={`${ult.champion}: ${ult.name}${dead ? " (dead)" : ""}`} width={size} height={size} />;
}

function UltRow({ ult, version, dead, best }: { ult: StolenUlt; version: string; dead: boolean; best: boolean }) {
  const rated = ult.score === null ? null : rating(ult.score);
  return (
    <li className={`su-row${best ? " is-best" : ""}`}>
      <Portrait ult={ult} version={version} size={best ? 48 : 36} dead={dead} />
      <div>
        <p><b>{ult.champion}</b> <span>{ult.name}</span>{rated && <em className={`su-${rated.tone}`}>{best && ult.score! >= 4 ? "Best to steal" : rated.word}</em>}{dead && <em>dead</em>}</p>
        <p className="su-does">{ult.does}</p>
        {ult.use && <p className="su-use">{ult.use}</p>}
      </div>
    </li>
  );
}

/**
 * For a champion whose ultimate takes an enemy's: the best one to take, what it does and when to cast it; the other four
 * on click. The order never changes during a game; a dead enemy (nothing to take) is greyed out.
 */
export function StealUlts({ view, version, dead = [], startOpen, notReady = false }: {
  view: StolenUlts; version: string; dead?: string[];
  /** All five shown until the player folds them (time to read: champ select, loading, dead). */
  startOpen: boolean;
  /** The player has not learned the ultimate yet. */
  notReady?: boolean;
}) {
  const [chosen, setChosen] = useState<boolean | null>(null);
  const open = chosen ?? startOpen;
  const best = view.ults[0]?.score != null ? view.ults[0] : null;
  const shown = open ? view.ults : best ? [best] : [];
  const rest = view.ults.filter((ult) => !shown.includes(ult));
  const note = view.research === "fresh" ? (notReady ? "from level 6; theirs can be any level" : null) : RESEARCH_NOTE[view.research];
  return (
    <section className={`steal-ults${!open && best ? " is-slim" : ""}`} aria-label="Enemy ultimates to steal">
      <header>
        <b><Link2 size={14} /> Ults to steal</b>
        {note && <small>{note}</small>}
        {rest.length > 0 && <span className="su-rest">{rest.map((ult) => <Portrait key={ult.champion} ult={ult} version={version} size={26} dead={dead.includes(ult.champion)} />)}</span>}
        <button type="button" className="su-toggle" onClick={() => setChosen(!open)} aria-expanded={open}>{open ? "Less" : "All ults"} <ChevronDown size={14} className={open ? "is-open" : ""} /></button>
      </header>
      {shown.length > 0 && <ol>{shown.map((ult) => <UltRow key={ult.champion} ult={ult} version={version} dead={dead.includes(ult.champion)} best={ult === best} />)}</ol>}
    </section>
  );
}
