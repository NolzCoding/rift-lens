// What a failed AI CLI run was about, read from its error text. Pure, shared by the runners.

/**
 * "setup": the provider cannot answer until the user acts (not installed, not signed in); "limit": the plan's usage limit;
 * "data": Riot's data was unreachable, so nothing was asked. None of them says anything about the question that was asked.
 */
export type AiProblem = "setup" | "limit" | "data";

const LIMIT = /quota|rate.?limit|usage limit|limit reached|(?:hit|reached|exceeded) (?:your|the)\b[^.\n]{0,40}\blimit|\b429\b|too many requests|RESOURCE_EXHAUSTED|\bcredits?\b|overloaded/i;
const SIGN_IN = /\bauthenticat(?:e|ion)\b|\bunauthenticated\b|\bunauthorized\b|\bnot (?:signed|logged) in\b|\b(?:sign|log)[ -]?in\b|\boauth\b|\bcredentials?\b|\bconsent\b|invalid api key|auth method/i;
/** Lines the CLIs print on every run ("Loaded cached credentials."): they say the login is fine. */
const HARMLESS = /cached credentials|(?:authentication|sign-?in|login) (?:successful|succeeded)/i;

/** Null when the text names neither. The limit comes first: its messages often mention signing in to another plan. */
export function aiProblem(text: string): "setup" | "limit" | null {
  const lines = text.split(/\r?\n/).filter((line) => !HARMLESS.test(line)).join("\n");
  return LIMIT.test(lines) ? "limit" : SIGN_IN.test(lines) ? "setup" : null;
}
