"use client";

import { Trees } from "lucide-react";

import { ItemIcon } from "@/components/live/shared";
import type { Camp, JunglePlan, PlanStep, Team } from "@/lib/jungle-plan";

// Same rule as lib/jungle-plan.ts campSide (kept here so this client component imports no server code).
const BLUE_QUARTER = new Set<Camp>(["Blue Sentinel", "Gromp", "Murk Wolves"]);
const sideOf = (camp: Camp, team: Team | null) => camp === "Scuttle Crab" ? "river" : !team ? null : (team === "ORDER") === BLUE_QUARTER.has(camp) ? "top" : "bot";
const SHORT: Record<Camp, string> = { "Blue Sentinel": "Blue", Gromp: "Gromp", "Murk Wolves": "Wolves", Raptors: "Raptors", "Red Brambleback": "Red", Krugs: "Krugs", "Scuttle Crab": "Scuttle" };
const clock = (seconds: number | null) => seconds === null ? null : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
const STATE_LABEL: Record<string, string | null> = {
  fresh: null, stale: "from an older patch", missing: "not researched yet", researching: "researching the opening…", queued: "opening queued", failed: "research failed",
};

/**
 * A jungler's opening: start items, the first clear camp by camp with which side of the map it is on, the move after it,
 * the first back and the second clear. `step` (live game) highlights where you are.
 */
export function JunglePlanCard({ champion, mode, team, plan, research, step, version }: {
  champion: string;
  mode: "ranked" | "swiftplay";
  team: Team | null;
  plan: JunglePlan | null;
  research?: string;
  step?: PlanStep;
  version: string;
}) {
  const status = research ? STATE_LABEL[research] : null;
  const first = plan?.clear.find((entry) => entry.camp !== "Scuttle Crab");
  const startSide = first ? sideOf(first.camp, team) : null;
  const row = (id: PlanStep, label: string, body: React.ReactNode) => (
    <li className={`jp-step${step === id ? " is-now" : ""}`}><span>{label}</span><div>{body}</div></li>
  );
  return (
    <section className="jungle-plan" aria-label={`${champion} jungle opening`}>
      <header>
        <b><Trees size={14} /> {champion} jungle opening · {mode === "swiftplay" ? "Swiftplay" : "Ranked / draft"}</b>
        {status && <small>{status}</small>}
      </header>
      {!plan && <p className="cs-note">Looked up in jungle guides once per patch; shows here when it is ready.</p>}
      {plan && (
        <>
          {!plan.modeSpecific && <p className="jp-caveat">No Swiftplay guide found: this is the ranked opening.</p>}
          <ol>
            {row("start", "Start", <>
              {plan.start.items.map((item) => <ItemIcon key={item.id} version={version} id={item.id} name={item.name} size={24} />)}
              {plan.start.note && <small>{plan.start.note}</small>}
            </>)}
            {row("clear", startSide && startSide !== "river" ? `Clear · start ${startSide} side` : "Clear", <p className="jp-camps">
              {plan.clear.map((entry, at) => {
                const side = sideOf(entry.camp, team);
                return <span key={`${entry.camp}-${at}`} title={entry.note || undefined}>{at > 0 && "→ "}<b>{SHORT[entry.camp]}</b>{side && side !== "river" && at > 0 && side !== sideOf(plan.clear[at - 1].camp, team) ? <i> ({side})</i> : null}{entry.note ? "*" : ""} </span>;
              })}
            </p>)}
            {row("afterClear", clock(plan.afterClear.time) ? `Then · ${clock(plan.afterClear.time)}` : "Then", <small>{plan.afterClear.note}</small>)}
            {row("firstBack", `Back${clock(plan.firstBack.time) ? ` · ${clock(plan.firstBack.time)}` : ""}${plan.firstBack.gold ? ` · ${plan.firstBack.gold}g` : ""}`, <>
              {plan.firstBack.buy.map((item) => <ItemIcon key={item.id} version={version} id={item.id} name={item.name} size={24} />)}
              {plan.firstBack.note && <small>{plan.firstBack.note}</small>}
            </>)}
            {row("secondClear", plan.secondClear.side === "either" ? "Next" : `Next · ${plan.secondClear.side} side`, <small>{plan.secondClear.note}</small>)}
          </ol>
          {plan.tips.length > 0 && <ul className="jp-tips">{plan.tips.map((tip) => <li key={tip}>{tip}</li>)}</ul>}
          <p className="cs-note">Patch {plan.patch} · {[...new Set(plan.sources.map((source) => source.site))].join(", ")}{team ? "" : " · sides show once your team side is known"}</p>
        </>
      )}
    </section>
  );
}
