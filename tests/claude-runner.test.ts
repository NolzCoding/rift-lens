// Claude Code runner (lib/claude-runner.ts) against a fake `claude` that answers like Claude Code 2.1's headless mode.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/claude-runner.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";

import { claudeStatus, resetClaudeRunner, runClaudeJson } from "@/lib/claude-runner";

const folder = await mkdtemp(path.join(os.tmpdir(), "rift-lens-claude-"));
const schemaPath = path.join(folder, "schema.json");
await writeFile(schemaPath, JSON.stringify({
  $schema: "https://json-schema.org/draft/2020-12/schema", type: "object", additionalProperties: false, required: ["answer", "items"],
  properties: { answer: { type: "string" }, items: { type: "array", items: { type: "string" } } },
}));
const saved = { path: process.env.RIFT_LENS_CLAUDE_PATH, key: process.env.ANTHROPIC_API_KEY };
after(() => {
  if (saved.path === undefined) delete process.env.RIFT_LENS_CLAUDE_PATH; else process.env.RIFT_LENS_CLAUDE_PATH = saved.path;
  if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.key;
});
beforeEach(() => resetClaudeRunner());

/** A fake claude: `behaviour` gets the args and the piped stdin and writes like the CLI would. */
async function fakeClaude(name: string, behaviour: string) {
  const file = path.join(folder, `${name}.mjs`);
  await writeFile(file, `
let input = "";
process.stdin.on("data", (chunk) => { input += chunk; });
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
  const result = (text, extra = {}) => process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: text, ...extra }));
  if (args[0] === "auth" && args[1] === "status") { process.stdout.write(JSON.stringify({ loggedIn: ${name !== "logged-out"}, authMethod: "claude.ai" })); return; }
  ${behaviour}
});`);
  process.env.RIFT_LENS_CLAUDE_PATH = file;
  resetClaudeRunner();
}
const run = (webSearch = false) => runClaudeJson({ cacheRoot: folder, schemaPath, prompt: "Say hi.", model: "unused", reasoning: "low", timeoutMs: 60_000, webSearch });

test("claude: prompt on stdin, locked down (no tools, no MCP, no settings, no API key), structured output used", async () => {
  process.env.ANTHROPIC_API_KEY = "placeholder-that-must-not-reach-claude";
  await fakeClaude("ok", `
    if (process.env.ANTHROPIC_API_KEY) { result("leaked api key", { is_error: true }); return; }
    const need = ["-p", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence"];
    if (need.some((entry) => !args.includes(entry)) || flag("--tools") !== "" || flag("--permission-mode") !== "dontAsk" || flag("--setting-sources") !== "local") { result("not locked down: " + args.join(" "), { is_error: true }); return; }
    const schema = JSON.parse(flag("--json-schema"));
    if (!schema.required.includes("answer") || "$schema" in schema) { result("bad schema (Claude Code rejects the $schema marker)", { is_error: true }); return; }
    if (!input.includes("Say hi.")) { result("prompt missing", { is_error: true }); return; }
    result("done", { structured_output: { answer: "hi", items: ["a"] } });`);
  assert.deepEqual(await run(), { answer: "hi", items: ["a"] });
  delete process.env.ANTHROPIC_API_KEY;
});

test("claude: web research allows only WebSearch and WebFetch; a JSON reply in the text works without structured output", async () => {
  await fakeClaude("web", `
    if (flag("--tools") !== "WebSearch,WebFetch" || flag("--allowedTools") !== "WebSearch,WebFetch") { result("bad tools", { is_error: true }); return; }
    result("Found it:\\n\`\`\`json\\n{\\"answer\\":\\"web\\",\\"items\\":[]}\\n\`\`\`");`);
  assert.deepEqual(await run(true), { answer: "web", items: [] });
});

test("claude: 'Not logged in' is a sign-in error with the hint; the status runs auth status, never a model", async () => {
  await fakeClaude("logged-out", `result("Not logged in · Please run /login", { is_error: true });`);
  await assert.rejects(() => run(), (error: Error & { details?: string }) => /not signed in/.test(error.message) && /auth login/.test(error.details || "") && (error as { problem?: string }).problem === "setup");
  resetClaudeRunner();
  const status = await claudeStatus();
  assert.equal(status.installed, true);
  assert.equal(status.signedIn, false);
  assert.match(status.hint, /auth login/);
});

test("claude: a reply that does not fit the schema is asked for once more, then rejected; usage limits are named", async () => {
  await fakeClaude("retry", `
    if (input.includes("previous reply could not be used")) result("{\\"answer\\":\\"fixed\\",\\"items\\":[]}");
    else result("{\\"answer\\":3}");`);
  assert.deepEqual(await run(), { answer: "fixed", items: [] });
  await fakeClaude("limit", `result("Claude AI usage limit reached|1764000000", { is_error: true });`);
  await assert.rejects(() => run(), /usage limit/);
  await fakeClaude("limit-now", `result("You've hit your limit · resets 10pm (Europe/Oslo)", { is_error: true });`);
  await assert.rejects(() => run(), (error: Error & { problem?: string }) => /usage limit/.test(error.message) && error.problem === "limit");
});

test("claude: signed in per auth status", async () => {
  await fakeClaude("status-ok", `result("{}");`);
  assert.equal((await claudeStatus()).signedIn, true);
});

test("claude: a copy that an app update removed is looked up again instead of failing the next call", async () => {
  await fakeClaude("old-version", `result("{\\"answer\\":\\"old\\",\\"items\\":[]}");`);
  assert.deepEqual(await run(), { answer: "old", items: [] });
  const old = process.env.RIFT_LENS_CLAUDE_PATH!;
  await fakeClaude("new-version", `result("{\\"answer\\":\\"new\\",\\"items\\":[]}");`);
  process.env.RIFT_LENS_CLAUDE_PATH = old;
  assert.deepEqual(await run(), { answer: "old", items: [] });
  await rm(old);
  process.env.RIFT_LENS_CLAUDE_PATH = path.join(folder, "new-version.mjs");
  assert.deepEqual(await run(), { answer: "new", items: [] });
});
