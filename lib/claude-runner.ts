import { spawn } from "node:child_process";
import { access, mkdir, readdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { aiProblem } from "@/lib/ai-failure";
import { conformToSchema, extractJson, type JsonSchema } from "@/lib/ai-json";
import { CodexRunError, type CodexJsonOptions } from "@/lib/codex-runner";
import { HIDDEN_START_FAILED, spawnHidden } from "@/lib/hidden-desktop";

// Runs Claude Code (`claude`, signed in with a Claude subscription — never an API key) for one JSON answer. The Claude
// desktop app ships its own copy (%LOCALAPPDATA%\Claude-Data\claude_*\claude-code\<version>\…\claude.exe), so having
// Claude desktop installed is enough; the stand-alone CLI works too.
//
// Headless shape (Claude Code 2.1): `-p` with the prompt on stdin, `--output-format json` prints one result object
// `{ type: "result", is_error, result, structured_output?, … }`; `--json-schema` asks for structured output. The run is
// locked down: built-in tools only WebSearch/WebFetch (or none), nothing else allowed, no MCP servers, no slash commands,
// no user/project settings or hooks, no saved session, in an empty folder of its own.

const MAX_OUTPUT = 2_000_000;
export const CLAUDE_SIGN_IN_HINT = "Sign in once: run `claude auth login` in a terminal (Rift Lens shows the full path) and choose your Claude account.";
export const CLAUDE_INSTALL_HINT = "Install the Claude desktop app (it includes Claude Code) or Claude Code (PowerShell: `irm https://claude.ai/install.ps1 | iex`), then sign in with `claude auth login`.";
const STATUS_TTL_MS = 60_000;

/** The executable, or Node + a script (RIFT_LENS_CLAUDE_PATH pointing at a .js file, used by the tests). */
type ClaudeCommand = { command: string; prefix: string[] };
type RunnerState = { binary?: Promise<ClaudeCommand | null>; signedIn: { value: boolean; at: number } | null; workspace?: Promise<string> };
const state: RunnerState = ((globalThis as { __riftLensClaudeRunner?: RunnerState }).__riftLensClaudeRunner ??= { signedIn: null });

async function exists(file: string) {
  try { await access(file); return true; } catch { return false; }
}

/** "2.1.330" → comparable numbers; folders that are not versions sort first. */
const versionKey = (name: string) => name.split(".").map((part) => Number(part) || 0);
const newerFirst = (a: string, b: string) => {
  const [left, right] = [versionKey(a), versionKey(b)];
  for (let at = 0; at < Math.max(left.length, right.length); at++) if ((right[at] || 0) !== (left[at] || 0)) return (right[at] || 0) - (left[at] || 0);
  return 0;
};

/** The newest Claude Code the Claude desktop app keeps (`…\Claude-Data\claude_<id>\claude-code\<version>\<hash>\claude.exe`). */
async function desktopClaude(): Promise<string | null> {
  const base = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Claude-Data") : null;
  if (!base) return null;
  for (const app of await readdir(base).catch(() => [] as string[])) {
    const root = path.join(base, app, "claude-code");
    for (const version of (await readdir(root).catch(() => [] as string[])).sort(newerFirst)) {
      for (const build of await readdir(path.join(root, version)).catch(() => [] as string[])) {
        const file = path.join(root, version, build, "claude.exe");
        if (await exists(file)) return file;
      }
    }
  }
  return null;
}

/** RIFT_LENS_CLAUDE_PATH, then PATH, then the installer's ~/.local/bin, npm's global install, then the desktop app's copy. */
async function findClaude(): Promise<ClaudeCommand | null> {
  const override = process.env.RIFT_LENS_CLAUDE_PATH;
  if (override && await exists(override)) return /\.(c|m)?js$/i.test(override) ? { command: process.execPath, prefix: [override] } : { command: override, prefix: [] };
  const name = process.platform === "win32" ? "claude.exe" : "claude";
  for (const folder of (process.env.PATH || "").split(path.delimiter).filter(Boolean)) {
    if (await exists(path.join(folder, name))) return { command: path.join(folder, name), prefix: [] };
  }
  const local = path.join(os.homedir(), ".local", "bin", name);
  if (await exists(local)) return { command: local, prefix: [] };
  // npm's global install is a .cmd shim on Windows, which cannot be started without a shell: its script runs on Node.
  const npmScript = process.env.APPDATA ? path.join(process.env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js") : "";
  if (npmScript && await exists(npmScript)) return { command: process.execPath, prefix: [npmScript] };
  const desktop = process.platform === "win32" ? await desktopClaude() : null;
  return desktop ? { command: desktop, prefix: [] } : null;
}

export async function claudeBinary(): Promise<ClaudeCommand | null> {
  // The desktop app replaces its versioned folder when it updates itself: a remembered copy that is gone is looked up again.
  const known = await state.binary?.catch(() => null);
  if (known && !await exists(known.prefix[0] || known.command)) state.binary = undefined;
  const pending = state.binary ??= findClaude();
  // A miss is re-checked next time (the user may install it while Rift Lens runs).
  pending.then((found) => { if (!found) state.binary = undefined; }, () => { state.binary = undefined; });
  return pending;
}

function cleanEnvironment() {
  const environment: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
  // Subscription login only: never hand Claude Code an API key (or another provider's keys) from this process.
  for (const key of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "OPENAI_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"]) delete environment[key];
  return environment;
}

/** `<cacheRoot>/claude`: an empty working folder, so Claude sees no project files and no CLAUDE.md. */
function workspace(cacheRoot: string) {
  const folder = path.join(cacheRoot, "claude");
  state.workspace ??= mkdir(folder, { recursive: true }).then(() => folder);
  state.workspace.catch(() => { state.workspace = undefined; });
  return state.workspace;
}

function stopTree(pid: number | undefined, kill: () => void) {
  if (process.platform === "win32" && pid) {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", kill);
  } else kill();
}

function runClaude(binary: ClaudeCommand, args: string[], cwd: string, input: string, timeoutMs: number) {
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
    // On a hidden desktop (lib/hidden-desktop.ts), like Antigravity: nothing it starts can flash a window.
    const child = spawnHidden(binary.command, [...binary.prefix, ...args], { cwd, env: cleanEnvironment() });
    let stdout = "";
    let stderr = "";
    let stopped: "timeout" | "output" | null = null;
    const stop = (reason: NonNullable<typeof stopped>) => { if (!stopped) { stopped = reason; stopTree(child.pid, () => child.kill()); } };
    const timer = setTimeout(() => stop("timeout"), timeoutMs);
    const capture = (target: "stdout" | "stderr") => (chunk: Buffer | string) => {
      if (target === "stdout") stdout += chunk.toString(); else stderr += chunk.toString();
      if (stdout.length + stderr.length > MAX_OUTPUT) stop("output");
    };
    child.stdout.on("data", capture("stdout"));
    child.stderr.on("data", capture("stderr"));
    child.stdin.on("error", () => { /* the CLI may exit before reading all of stdin */ });
    child.on("error", (error) => { clearTimeout(timer); state.binary = undefined; reject(new CodexRunError("Claude Code could not be started.", error.message, "setup")); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (stopped === "timeout") reject(new CodexRunError(`Claude took longer than ${Math.round(timeoutMs / 1000)} seconds and was stopped.`));
      else if (stopped === "output") reject(new CodexRunError("Claude returned too much output and was stopped."));
      else if (code === HIDDEN_START_FAILED && !stdout) { state.binary = undefined; reject(new CodexRunError("Claude Code could not be started.", stderr.slice(-300), "setup")); }
      else resolve({ stdout, stderr, code });
    });
    child.stdin.end(input);
  });
}

/** Model per reasoning level (RIFT_LENS_CLAUDE_MODEL / _FAST override): Sonnet, at the matching effort. */
export function claudeOptions(reasoning: string) {
  const effort = reasoning === "low" || reasoning === "high" ? reasoning : "medium";
  const model = (reasoning === "low" ? process.env.RIFT_LENS_CLAUDE_MODEL_FAST : "") || process.env.RIFT_LENS_CLAUDE_MODEL || "sonnet";
  return { effort, model };
}

export function claudeModelLabel(reasoning: string) {
  const { effort, model } = claudeOptions(reasoning);
  return `claude:${model}:${effort}`;
}

/** `claude auth status` → signed in or not (cached a minute). Never runs a model. */
async function signedIn(binary: ClaudeCommand): Promise<boolean | null> {
  if (state.signedIn && Date.now() - state.signedIn.at < STATUS_TTL_MS) return state.signedIn.value;
  try {
    const result = await runClaude(binary, ["auth", "status"], os.tmpdir(), "", 20_000);
    const parsed = extractJson(result.stdout) as { loggedIn?: unknown } | undefined;
    if (typeof parsed?.loggedIn !== "boolean") return null;
    state.signedIn = { value: parsed.loggedIn, at: Date.now() };
    return parsed.loggedIn;
  } catch { return null; }
}

/** Installed + signed in, for status displays (runs `claude auth status`, never a model). */
export async function claudeStatus() {
  const binary = await claudeBinary();
  const loggedIn = binary ? await signedIn(binary) : false;
  const where = binary ? `"${binary.prefix[0] || binary.command}"` : "";
  return {
    installed: Boolean(binary),
    signedIn: loggedIn === true,
    hint: !binary ? CLAUDE_INSTALL_HINT
      : loggedIn === false ? `Sign in once: in a terminal run ${binary.prefix.length ? `node ${where}` : `& ${where}`} auth login and choose your Claude account.`
      : loggedIn === null ? "Installed. Sign-in is checked on the first AI call." : "",
  };
}

type Envelope = { type?: string; is_error?: boolean; result?: unknown; structured_output?: unknown; subtype?: string };

function envelopeOf(stdout: string): Envelope | null {
  const parsed = extractJson(stdout) as Envelope | undefined;
  return parsed && typeof parsed === "object" && "result" in parsed ? parsed : null;
}

function failureFrom(result: { stdout: string; stderr: string; code: number | null }, envelope: Envelope | null) {
  const message = typeof envelope?.result === "string" ? envelope.result : "";
  const tail = `${message}\n${result.stderr}`.trim();
  const problem = aiProblem(tail);
  if (problem === "limit") return new CodexRunError("Claude's usage limit was reached. Try again later or switch the AI provider.", tail.slice(-1200), "limit");
  if (problem === "setup") {
    state.signedIn = { value: false, at: Date.now() };
    return new CodexRunError("Claude Code is not signed in with your Claude account.", `${CLAUDE_SIGN_IN_HINT}${message ? ` (${message.slice(0, 200)})` : ""}`, "setup");
  }
  return new CodexRunError("Claude could not finish the analysis.", tail.slice(-1600) || `exit code ${result.code}`);
}

/** One headless Claude turn: the schema as structured output (and in the prompt), the answer checked, one retry when it does not fit. */
export async function runClaudeJson(options: CodexJsonOptions): Promise<unknown> {
  const binary = await claudeBinary();
  if (!binary) throw new CodexRunError("Claude Code was not found on this computer.", CLAUDE_INSTALL_HINT, "setup");
  const schema = JSON.parse(await readFile(options.schemaPath, "utf8")) as JsonSchema;
  const webSearch = options.webSearch === true;
  const cwd = await workspace(options.cacheRoot);
  const { effort, model } = claudeOptions(options.reasoning);
  const deadline = Date.now() + options.timeoutMs;
  const tools = webSearch ? "WebSearch,WebFetch" : "";
  const args = [
    "-p", "--output-format", "json", "--model", model, "--effort", effort,
    "--tools", tools, ...(tools ? ["--allowedTools", tools] : []), "--permission-mode", "dontAsk",
    "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--setting-sources", "local",
    // Without the "$schema" draft marker: Claude Code's validator rejects draft 2020-12's meta-schema URL.
    "--json-schema", JSON.stringify(Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$schema"))),
  ];
  const rules = [
    "",
    "---",
    webSearch
      ? "Research with web search (and open the pages it finds) before answering; cite only pages you actually used."
      : "Answer from the information above; do not use any tools.",
    "Reply with exactly one JSON object matching the JSON Schema you were given: every required key, no extra keys, null only where allowed.",
  ].join("\n");
  let prompt = `${options.prompt}\n${rules}`;
  let lastProblem = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 15_000) break;
    const result = await runClaude(binary, args, cwd, prompt, remaining);
    const envelope = envelopeOf(result.stdout);
    if (!envelope || envelope.is_error) throw failureFrom(result, envelope);
    state.signedIn = { value: true, at: Date.now() };
    const answer = envelope.structured_output ?? (typeof envelope.result === "string" ? extractJson(envelope.result) : undefined);
    const checked = answer === undefined ? { ok: false as const, error: "the reply was not JSON" } : conformToSchema(answer, schema);
    if (checked.ok) return checked.value;
    lastProblem = `${checked.error}\n${String(envelope.result || "").slice(-800)}`;
    prompt = `${options.prompt}\n${rules}\n\nYour previous reply could not be used (${checked.error}). Reply again with only the corrected JSON object.`;
  }
  throw new CodexRunError("Claude returned advice Rift Lens could not read.", lastProblem.slice(-1200));
}

/** Forget the found CLI and the sign-in result (tests). */
export function resetClaudeRunner() {
  state.binary = undefined;
  state.signedIn = null;
  state.workspace = undefined;
}
