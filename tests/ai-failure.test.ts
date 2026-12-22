// What a failed AI CLI run was about (lib/ai-failure.ts), and the Gemini and Codex runners' use of it.
// Run: node --import ./scripts/alias.mjs --experimental-transform-types --no-warnings --test tests/ai-failure.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { aiProblem } from "@/lib/ai-failure";
import { runCodex } from "@/lib/codex-runner";

test("the limit and sign-in messages of the four CLIs", () => {
  for (const text of [
    "Claude AI usage limit reached|1764000000", "You've hit your limit · resets 10pm (Europe/Oslo)", "5-hour limit reached ∙ resets 3pm", "You've reached your weekly limit",
    "Weekly usage limit reached for your plan", "429 RESOURCE_EXHAUSTED", "Quota exceeded for quota metric",
    "Loaded cached credentials.\nYou have exhausted your daily quota. Sign in with another account to continue.",
  ]) assert.equal(aiProblem(text), "limit", text);
  for (const text of ["Not logged in · Please run /login", "Error: authentication required. Run agy to sign in.", "OAuth token has expired", "API Error: 401 Unauthorized", "Please set an Auth method"]) assert.equal(aiProblem(text), "setup", text);
});

test("ordinary failures are neither, whatever the CLI logs on every run", () => {
  for (const text of ["Loaded cached credentials.\nTypeError: x is not a function", "Logging to C:\\temp\\agy.log\nplugin crashed", "Assigning tools failed", ""]) assert.equal(aiProblem(text), null, text);
});

test("gemini: 'Loaded cached credentials.' with an unrelated crash is not reported as signed out", async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "rift-lens-gemini-"));
  await mkdir(path.join(folder, ".gemini"));
  await writeFile(path.join(folder, ".gemini", "oauth_creds.json"), "{}");
  await writeFile(path.join(folder, "schema.json"), JSON.stringify({ type: "object" }));
  const cli = path.join(folder, "gemini.mjs");
  await writeFile(cli, `process.stdin.resume(); process.stdin.on("end", () => { process.stderr.write("Loaded cached credentials.\\nTypeError: boom"); process.exit(1); });`);
  process.env.GEMINI_CLI_HOME = folder;
  process.env.RIFT_LENS_GEMINI_PATH = cli;
  const { runGeminiJson } = await import("@/lib/gemini-runner");
  await assert.rejects(runGeminiJson({ cacheRoot: folder, schemaPath: path.join(folder, "schema.json"), prompt: "hi", model: "", reasoning: "low", timeoutMs: 30_000 }),
    (error: Error & { problem?: string }) => /could not finish/.test(error.message) && error.problem === undefined);
});

test("codex: its usage limit is named; a page quoted earlier in the log is not taken for it", async () => {
  const codex = (stderr: string) => runCodex(process.execPath, ["-e", `process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = 1;`], os.tmpdir(), undefined, 20_000);
  await assert.rejects(codex("ERROR: You've hit your usage limit. Upgrade to Pro or try again at 3:12 PM."), (error: Error & { problem?: string }) => /usage limit was reached/.test(error.message) && error.problem === "limit");
  await assert.rejects(codex(`web page: usage limit reached${" ".repeat(700)}ERROR: stream disconnected`), (error: Error & { problem?: string }) => error.problem === undefined);
});

test("codex installed while Rift Lens runs is found without a restart", async () => {
  const { codexExecutable } = await import("@/lib/codex-runner");
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), "rift-lens-codex-")), "codex.exe");
  process.env.RIFT_LENS_CODEX_PATH = file;
  assert.notEqual(await codexExecutable(), file);
  await writeFile(file, "");
  assert.equal(await codexExecutable(), file);
});
