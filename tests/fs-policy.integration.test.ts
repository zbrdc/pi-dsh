import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHarness, fauxAssistantMessage, fauxToolCall } from "./support/pi-session.ts";

/** read → own background job rewrites the file → edit. With re-observe the edit goes through; without it the policy blocks the stale view. */
for (const reobserve of [false, true]) {
  test(`an edit after the agent's own job changed the file (fsReobserveAfterOwnJobs: ${reobserve})`, async (t) => {
    const h = await createHarness({ config: { fsReobserveAfterOwnJobs: reobserve } });
    t.after(() => h.dispose());
    const file = join(h.cwd, "notes.txt");
    writeFileSync(file, "alpha\nbeta\n");
    h.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("read", { path: file })]),
      fauxAssistantMessage([fauxToolCall("bash", { command: `printf 'gamma\\n' >> ${file}`, run_in_background: true })]),
      fauxAssistantMessage("waiting for the job"),
      fauxAssistantMessage([fauxToolCall("edit", { path: file, oldText: "beta", newText: "BETA" })]),
      fauxAssistantMessage("done"),
    ]);
    await h.session.prompt("go");
    await h.waitForCalls(5, 10_000);
    await h.settled();
    const edit = h.events.find((e) => e.type === "message_end" && e.message?.role === "toolResult" && e.message.toolName === "edit")?.message;
    assert.ok(edit, "the edit ran");
    assert.equal(edit.isError, !reobserve, JSON.stringify(edit.content));
    if (!reobserve) assert.match(JSON.stringify(edit.content), /FS_STALE_VERSION/);
  });
}
