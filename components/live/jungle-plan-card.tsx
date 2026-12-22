"use client";

import { useState, type ReactNode } from "react";
import { ChevronDown, Trees } from "lucide-react";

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

type Row = { id: PlanStep; label: string; body: ReactNode };

/** The plan as rows in the order they are played. */
function planRows(plan: JunglePlan, team: Team | null, version: string): Row[] {
  const first = plan.clear.find((entry) => entry.camp !== "Scuttle Crab");
  const startSide = first ? sideOf(first.camp, team) : null;
  const icons = (items: JunglePlan["start"]["items"]) => items.map((item) => <ItemIcon key={item.id} version={version} id={item.id} name={item.name} size={24} />);
  return [
    { id: "start", label: "Start", body: <>{icons(plan.start.items)}{plan.start.note && <small>{plan.start.note}</small>}</> },
    { id: "clear", label: startSide && startSide !== "river" ? `Clear · start ${startSide} side` : "Clear", body: (
      <p className="jp-camps">
        {plan.clear.map((entry, at) => {
          const side = sideOf(entry.camp, team);
          return <span key={`${entry.camp}-${at}`} title={entry.note || undefined}>{at > 0 && "→ "}<b>{SHORT[entry.camp]}</b>{side && side !== "river" && at > 0 && side !== sideOf(plan.clear[at - 1].camp, team) ? <i> ({side})</i> : null}{entry.note ? "*" : ""} </span>;
        })}
      </p>
    ) },
    { id: "afterClear", label: clock(plan.afterClear.time) ? `Then · ${clock(plan.afterClear.time)}` : "Then", body: <small>{plan.afterClear.note}</small> },
    { id: "firstBack", label: `Back${clock(plan.firstBack.time) ? ` · ${clock(plan.firstBack.time)}` : ""}${plan.firstBack.gold ? ` · ${plan.firstBack.gold}g` : ""}`, body: <>{icons(plan.firstBack.buy)}{plan.firstBack.note && <small>{plan.firstBack.note}</small>}</> },
    { id: "secondClear", label: plan.secondClear.side === "either" ? "Next" : `Next · ${plan.secondClear.side} side`, body: <small>{plan.secondClear.note}</small> },
  ];
}

const StepRow = ({ row, now }: { row: Row; now: boolean }) => <li className={`jp-step${now ? " is-now" : ""}`}><span>{row.label}</span><div>{row.body}</div></li>;

/**
 * A jungler's opening: start items, the first clear camp by camp with which side of the map it is on, the move after it,
 * the first back and the second clear.
 */
export function JunglePlanCard({ champion, mode, team, plan, research, version }: {
  champion: string;
  mode: "ranked" | "swiftplay";
  team: Team | null;
  plan: JunglePlan | null;
  research?: string;
  version: string;
}) {
  const status = research ? STATE_LABEL[research] : null;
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
          <ol>{planRows(plan, team, version).map((row) => <StepRow key={row.id} row={row} now={false} />)}</ol>
          {plan.tips.length > 0 && <ul className="jp-tips">{plan.tips.map((tip) => <li key={tip}>{tip}</li>)}</ul>}
          <p className="cs-note">Patch {plan.patch} · {[...new Set(plan.sources.map((source) => source.site))].join(", ")}{team ? "" : " · sides show once your team side is known"}</p>
        </>
      )}
    </section>
  );
}

/** In game: one glance at the step you are at and the one after it; the whole opening unfolds on click. */
export function JungleStepBar({ team, plan, step, version }: { team: Team | null; plan: JunglePlan; step: PlanStep | null; version: string }) {
  const [open, setOpen] = useState(false);
  const rows = planRows(plan, team, version);
  const at = Math.max(0, rows.findIndex((row) => row.id === step));
  const shown = open ? rows : rows.slice(at, at + 2);
  return (
    <section className="jungle-plan is-live" aria-label="Your jungle opening">
      <ol>{shown.map((row) => <StepRow key={row.id} row={row} now={row.id === rows[at].id} />)}</ol>
      <button type="button" className="jp-toggle" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <Trees size={14} /> {open ? "Less" : "Whole opening"} <ChevronDown size={14} className={open ? "is-open" : ""} />
      </button>
      {open && !plan.modeSpecific && <p className="jp-caveat">No Swiftplay guide found: this is the ranked opening.</p>}
    </section>
  );
}
