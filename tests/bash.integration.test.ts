import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHarness, fauxAssistantMessage, fauxToolCall, harnessAgentDir } from "./support/pi-session.ts";

test("Escape kills a foreground bash command instead of waiting for it", async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30", description: "long sleep" })]),
    fauxAssistantMessage("must not be requested after the abort"),
  ]);
  const started = Date.now();
  const run = h.session.prompt("sleep for a while");
  await h.until(() => h.events.some((e) => e.type === "tool_execution_start"));
  await h.session.abort();
  await run;
  assert.ok(Date.now() - started < 10_000, "the abort waited for the command to finish");
  const result = h.events.find((e) => e.type === "tool_execution_end");
  assert.equal(result?.isError, true);
  assert.match(JSON.stringify(result?.result), /command aborted/);
});

test("a command the shell rejects before running is an error result, not a clean success", async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "if true; then echo SHOULD_NOT_PRINT", description: "unterminated shell" })]),
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("run a broken command");
  const result = h.events.find((e) => e.type === "tool_execution_end");
  assert.equal(result?.isError, true, "no exit file means the command never ran");
  const body = JSON.stringify(result?.result);
  assert.match(body, /exit file not written/);
  assert.match(body, /unexpected end of file|near unexpected token/, "bash's own diagnosis reaches the result");
  assert.doesNotMatch(body, /SHOULD_NOT_PRINT/);
});

test("a promoted foreground command announces its completion with the exit code and an output tail", async (t) => {
  const h = await createHarness({ config: { jobNoticeTailChars: 200 } });
  t.after(() => h.dispose());
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 3; echo late-output", description: "outlives its timeout", timeout: 1 })]),
    fauxAssistantMessage("still waiting"), // answers the promotion result before the job ends
    fauxAssistantMessage("collected"), // woken by the completion notice
  ]);
  await h.session.prompt("run the slow command");
  await h.waitForCalls(3, 10_000);
  await h.settled();
  const promoted = h.events.find((e) => e.type === "tool_execution_end");
  assert.match(JSON.stringify(promoted?.result), /still running as background job/);
  // Notices reach the model as one coalesced message, so read both the batch and the single-notice type.
  const notice = ["pi-dsh/notices", "pi-dsh/job-complete"].flatMap((type) => h.customMessages(type)).join("\n");
  assert.match(notice, /finished \[status: completed, exit code 0\]/);
  assert.match(notice, /late-output/, "the notice carries the output tail when configured");
});

test("a message that exceeds the per-message tool-call budget has the surplus calls blocked", async (t) => {
  const h = await createHarness({ config: { maxToolCallsPerMessage: 2 } });
  t.after(() => h.dispose());
  h.faux.setResponses([
    fauxAssistantMessage([1, 2, 3, 4].map((i) => fauxToolCall("bash", { command: `echo n${i}` }))),
    fauxAssistantMessage([5, 6].map((i) => fauxToolCall("bash", { command: `echo n${i}` }))), // a new assistant message: budget resets
    fauxAssistantMessage("done"),
  ]);
  await h.session.prompt("run six");
  const results = h.events.filter((e) => e.type === "message_end" && e.message?.role === "toolResult").map((e) => e.message);
  assert.equal(results.length, 6);
  assert.deepEqual(results.map((r) => r.isError), [false, false, true, true, false, false], "the budget is per assistant message");
  assert.match(JSON.stringify(results[2].content), /TOOL_CALL_BUDGET/);
  assert.match(JSON.stringify(results[0].content), /n1/);
  assert.match(JSON.stringify(results[5].content), /n6/);
});

test("session start removes the job files of jobs older than jobRetentionDays and keeps the rest", async (t) => {
  const old = new Date(Date.now() - 10 * 86_400_000);
  const oldCwd = mkdtempSync(join(tmpdir(), "pi-dsh-retention-ws-"));
  const workspaceJobs = join(oldCwd, ".pi-dsh", "jobs");
  mkdirSync(workspaceJobs, { recursive: true });
  for (const [stem, date] of [["bash-old", old], ["bash-new", new Date()]] as const) {
    writeFileSync(join(workspaceJobs, `${stem}.out`), "output"); writeFileSync(join(workspaceJobs, `${stem}.exit`), "0");
    utimesSync(join(workspaceJobs, `${stem}.exit`), date, date);
  }
  const registry = join(harnessAgentDir(), "pi-dsh", "jobs", "other-owner");
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, "bash-gone.json"), JSON.stringify({ snap: { id: "bash-gone", kind: "bash", label: "gone", status: "completed", startedAt: old.getTime(), finishedAt: old.getTime() }, owner: "other-owner" }));
  writeFileSync(join(registry, "bash-gone.log"), "mirror"); utimesSync(join(registry, "bash-gone.log"), old, old);
  t.after(() => rmSync(oldCwd, { recursive: true, force: true }));
  const h = await createHarness({ config: { jobRetentionDays: 1 }, cwd: oldCwd }); // session_start fires with the first prompt
  t.after(() => h.dispose());
  h.faux.setResponses([fauxAssistantMessage("done")]);
  await h.session.prompt("hello");
  assert.equal(existsSync(join(workspaceJobs, "bash-old.out")), false, "the old pair goes");
  assert.equal(existsSync(join(workspaceJobs, "bash-old.exit")), false);
  assert.equal(existsSync(join(workspaceJobs, "bash-new.out")), true, "a recent pair stays");
  assert.equal(existsSync(join(registry, "bash-gone.json")), false, "an old snapshot of another owner goes");
  assert.equal(existsSync(join(registry, "bash-gone.log")), false);
});

test("Escape interrupts a job_output wait at once and the job keeps running", async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30", description: "long job", run_in_background: true })]),
    // Reads the job id from the bash result, then blocks in job_output as the sessions in the report did.
    (context: { messages: Array<{ role: string; content?: unknown }> }) => {
      const started = context.messages.filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m.content)).find((c) => /started background job/.test(c)) ?? "";
      const jobId = /bash-[\w-]+/.exec(started)?.[0];
      return Promise.resolve(fauxAssistantMessage([fauxToolCall("job_output", { job_id: jobId ?? "bash-missing", wait: true, timeout_ms: 600_000 })]));
    },
    fauxAssistantMessage([fauxToolCall("job_list", {})]),
    fauxAssistantMessage("done"),
  ]);
  const run = h.session.prompt("start a long job and wait for it");
  await h.until(() => h.events.some((e) => e.type === "tool_execution_start" && e.toolName === "job_output"), 10_000);
  const started = Date.now();
  await h.session.abort();
  await run;
  assert.ok(Date.now() - started < 10_000, "the abort waited for the job_output wait to time out");
  const wait = h.events.filter((e) => e.type === "tool_execution_end").at(-1)!;
  assert.equal(wait.isError, true);
  assert.match(JSON.stringify(wait.result), /wait aborted; the job keeps running/);
  // The job survived the aborted wait.
  await h.session.prompt("list jobs");
  await h.settled();
  const listed = h.events.filter((e) => e.type === "tool_execution_end").at(-1)!;
  assert.match(JSON.stringify(listed.result), /running/);
});

test("Escape interrupts a bash_persistent command", async (t) => {
  const h = await createHarness();
  t.after(() => h.dispose());
  h.faux.setResponses([
    fauxAssistantMessage([fauxToolCall("bash_persistent", { command: "sleep 30", timeout_ms: 600_000 })]),
    fauxAssistantMessage("must not be requested after the abort"),
  ]);
  const started = Date.now();
  const run = h.session.prompt("sleep in the persistent shell");
  await h.until(() => h.events.some((e) => e.type === "tool_execution_start"));
  await h.session.abort();
  await run;
  assert.ok(Date.now() - started < 10_000, "the abort waited for the command");
  const result = h.events.find((e) => e.type === "tool_execution_end");
  assert.equal(result?.isError, true);
  assert.match(JSON.stringify(result?.result), /command aborted/);
});

