// When the live page gives up on a game that stopped answering (components/live-game-dashboard.tsx).

/** The local route answers within a few seconds even when League does not; longer means it hangs. */
export const LIVE_TIMEOUT_MS = 9000;
/** Polls (2.5s apart) in a row without a game before the live screen is left: a lagging client misses one or two. */
export const MISSES_BEFORE_OFFLINE = 4;
/** Rift Lens' own server not answering (restart after an update): the game is most likely still on. */
const MISSES_BEFORE_LOST = 12;

/**
 * One more poll without a game. `gone` = the server answered that League has no match; false = the server itself did not
 * answer. `ended` = the last snapshot already had the result, so the feed closing is expected.
 */
export function missedPoll({ misses, gone, ended }: { misses: number; gone: boolean; ended: boolean }): { leave: boolean } {
  return { leave: ended ? gone : misses >= (gone ? MISSES_BEFORE_OFFLINE : MISSES_BEFORE_LOST) };
}
