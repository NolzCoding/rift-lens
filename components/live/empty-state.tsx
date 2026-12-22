"use client";

import type { ReactNode } from "react";
import { Activity, Radio, RefreshCw, ShieldAlert, Sparkles } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { Connection } from "@/components/live/shared";

export function EmptyState({ connection, reason, onRetry, settings, champSelect, lastGame }: {
  connection: Connection; reason: string; onRetry: () => void; settings?: ReactNode; champSelect?: ReactNode;
  /** The result and takeaways of the game that just ended. */
  lastGame?: ReactNode;
}) {
  const connecting = connection === "connecting";
  // "error" = Rift Lens' own server did not answer; "offline" = it did, and League has no match.
  const lost = connection === "error";
  return (
    <section className="live-empty">
      {settings && <div className="live-empty-settings">{settings}</div>}
      {lastGame && <div className="live-last-game">{lastGame}</div>}
      {/* Hidden while a champ select is on screen (app/globals.css): the pick helper is what matters then. */}
      <div className="live-waiting">
        {!lastGame && <div className={`live-radar ${connecting ? "is-scanning" : ""}`}><Radio size={32} /></div>}
        <Badge tone={connecting ? "info" : "warn"}>{connecting ? "Connecting" : lost ? "Not connected" : "Waiting for match"}</Badge>
        {!lastGame && <h1>{connecting ? "Checking League's local live feed…" : lost ? "Rift Lens' server is not answering." : "Start or enter a League match."}</h1>}
        <p>{lastGame && !lost ? "Your next game shows up here by itself." : reason || "Rift Lens checks only Riot's exposed local API. It does not read game memory."}</p>
        <Button variant="ghost" onClick={onRetry}><RefreshCw size={14} /> Check now</Button>
      </div>
      {champSelect}
      <div className="live-empty-notes">
        <span><Activity size={13} /> League must be in an active match</span>
        <span><ShieldAlert size={13} /> Uses Riot&apos;s Live Client API (on automatically in a match, nothing to enable)</span>
        <span><Sparkles size={13} /> AI runs on HELP ME, on death and at loading (AI provider and toggles: gear, top right)</span>
      </div>
    </section>
  );
}
