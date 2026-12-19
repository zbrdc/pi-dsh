import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobRegistry, readTail, sweepJobFiles } from "../src/jobs.ts";
import { runShellJob } from "../src/terminal.ts";

const scratch = mkdtempSync(join(tmpdir(), "pi-dsh-jobs-"));
// bubblewrap mounts a fresh tmpfs over /tmp, which would hide a /tmp workspace.
const sandboxable = existsSync("/usr/bin/bwrap") && !scratch.startsWith("/tmp/");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Start `command`, cancel it after `afterMs`, and report how the shell ended and how long that took. */
async function cancelAfter(command: string, opts: { afterMs?: number; killGraceMs: number; sandboxMode?: "workspace-write" }) {
  const controller = new AbortController();
  const started = Date.now();
  const run = runShellJob({ command, cwd: scratch, signal: controller.signal, append: () => undefined, killGraceMs: opts.killGraceMs, sandboxMode: opts.sandboxMode });
  await sleep(opts.afterMs ?? 300);
  const cancelledAt = Date.now();
  controller.abort();
  const { exitCode } = await run;
  return { exitCode, waitedMs: Date.now() - cancelledAt, totalMs: Date.now() - started };
}

test("a cancelled job gets SIGTERM first, so its cleanup handler runs", async () => {
  const marker = join(scratch, "term-cleanup.txt");
  const { waitedMs } = await cancelAfter(`trap 'echo cleaned > ${marker}; exit 0' TERM; sleep 30 & wait`, { killGraceMs: 5000 });
  assert.equal(readFileSync(marker, "utf8").trim(), "cleaned");
  assert.ok(waitedMs < 3000, `waited ${waitedMs}ms; the handler should end the job without using the grace period`);
});

test("a job that ignores SIGTERM is killed once the grace period passes", async () => {
  const { waitedMs } = await cancelAfter("trap '' TERM; while true; do sleep 0.1; done", { killGraceMs: 400 });
  assert.ok(waitedMs >= 300, `killed after ${waitedMs}ms, before the grace period`);
  assert.ok(waitedMs < 5000, `still running ${waitedMs}ms after cancel`);
});

test("a straggler that outlives the shell is swept with SIGKILL", async () => {
  const pidFile = join(scratch, "straggler.pid");
  await cancelAfter(`(trap '' TERM; echo $BASHPID > ${pidFile}; exec sleep 30) & wait`, { killGraceMs: 400 });
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  await sleep(100);
  assert.throws(() => process.kill(pid, 0), /ESRCH/, "the straggler is still alive");
});

test("a job that was already cancelled when it starts is still terminated", async () => {
  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  await runShellJob({ command: "sleep 30", cwd: scratch, signal: controller.signal, append: () => undefined, killGraceMs: 400 });
  assert.ok(Date.now() - started < 5000);
});

test("a sandboxed job gets the same SIGTERM cleanup", { skip: !sandboxable && "bubblewrap unavailable or scratch is under /tmp" }, async () => {
  const marker = join(scratch, "sandbox-term-cleanup.txt");
  const { waitedMs } = await cancelAfter(`trap 'echo cleaned > ${marker}; exit 0' TERM; sleep 30 & wait`, { killGraceMs: 5000, sandboxMode: "workspace-write" });
  await sleep(100);
  assert.equal(readFileSync(marker, "utf8").trim(), "cleaned");
  assert.ok(waitedMs < 3000, `waited ${waitedMs}ms`);
});

test("a killed job records why it was cancelled", async () => {
  const jobs = new JobRegistry();
  const hang = async (h: { signal: AbortSignal }) => { await new Promise<void>((res) => { h.signal.addEventListener("abort", () => res(), { once: true }); }); };
  const id = jobs.start({ kind: "bash", label: "hang", owner: "s", run: hang });
  const killed = await jobs.kill(id, "s", "  no longer needed ");
  assert.equal(killed.job.status, "killed");
  assert.equal(killed.job.detail, "no longer needed");
  assert.match((await jobs.output(id, "s")).text, /\[status: killed \(no longer needed\)\]/);

  const unexplained = jobs.start({ kind: "bash", label: "hang", owner: "s", run: hang });
  assert.equal((await jobs.kill(unexplained, "s")).job.detail, "cancelled");
});

test("a job that finished before the kill keeps no kill reason", async () => {
  const jobs = new JobRegistry();
  const id = jobs.start({ kind: "bash", label: "quick", owner: "s", run: async () => undefined });
  await jobs.output(id, "s", { wait: true });
  const late = await jobs.kill(id, "s", "too late");
  assert.equal(late.outcome, "already-finished");
  assert.equal(late.job.status, "completed");
  assert.equal(late.job.detail, undefined);
});

test("session teardown marks running jobs as ended with the session", async () => {
  const jobs = new JobRegistry();
  const id = jobs.start({ kind: "bash", label: "hang", owner: "s", run: async (h) => { await new Promise<void>((res) => h.signal.addEventListener("abort", () => res(), { once: true })); } });
  await jobs.disposeOwner("s");
  const [snap] = jobs.list("s");
  assert.equal(snap?.id, id);
  assert.equal(snap?.detail, "session ended");
});

test("a durable job keeps a here-document terminator that ends the command", async () => {
  const outFile = join(scratch, "heredoc.out");
  const exitFile = join(scratch, "heredoc.exit");
  writeFileSync(outFile, ""); writeFileSync(exitFile, "");
  // Models end such commands with the terminator and no trailing newline.
  const command = "cat <<'EOF'\nhello from the here-document\nEOF";
  const { exitCode } = await runShellJob({ command, cwd: scratch, signal: new AbortController().signal, append: () => undefined, outFile, exitFile });
  const output = readFileSync(outFile, "utf8");
  assert.equal(exitCode, 0);
  assert.equal(readFileSync(exitFile, "utf8"), "0", "the wrapper's exit-file write must run");
  assert.equal(output, "hello from the here-document\n");
  assert.doesNotMatch(output, /delimited by end-of-file|syntax error/);
});

test("the wrapper keeps a trailing newline and a trailing comment intact", async () => {
  const cases: Array<{ name: string; command: string; output: string }> = [
    { name: "terminator then newline", command: "cat <<'EOF'\nhello\nEOF\n", output: "hello\n" },
    { name: "line comment", command: "echo hi # note", output: "hi\n" },
  ];
  for (const c of cases) {
    const outFile = join(scratch, `shape-${Math.random().toString(36).slice(2, 8)}.out`);
    const exitFile = `${outFile}.exit`;
    writeFileSync(outFile, ""); writeFileSync(exitFile, "");
    const { exitCode } = await runShellJob({ command: c.command, cwd: scratch, signal: new AbortController().signal, append: () => undefined, outFile, exitFile });
    assert.equal(exitCode, 0, c.name);
    assert.equal(readFileSync(exitFile, "utf8"), "0", `${c.name}: exit file`);
    assert.equal(readFileSync(outFile, "utf8"), c.output, c.name);
  }
});

test("a job that outlives its foreground wait still announces completion", async () => {
  const registry = new JobRegistry();
  const settled: string[] = [];
  registry.onSettle = (snap, info) => { settled.push(`${snap.id}:${snap.status}:awaited=${info.awaited}`); };
  const id = registry.start({ kind: "bash", label: "slow", owner: "o", run: async () => { await sleep(1000); } });
  const first = await registry.output(id, "o", { wait: true, timeoutMs: 50 });
  assert.equal(first.job.status, "running", "the wait gave up while the job ran");
  await sleep(2000);
  assert.deepEqual(settled, [`${id}:completed:awaited=false`], "the settle notice must fire for a job nobody is waiting on");
});

const DAY = 86_400_000;
const tenDaysAgo = new Date(Date.now() - 10 * DAY);
function aged(path: string) { utimesSync(path, tenDaysAgo, tenDaysAgo); }
function snapshot(dir: string, id: string, fields: Record<string, unknown>) {
  const file = join(dir, `${id}.json`);
  writeFileSync(file, JSON.stringify({ snap: { id, kind: "bash", label: id, status: "completed", startedAt: Date.now() - 10 * DAY, ...fields }, owner: "o" }));
  return file;
}

test("the retention sweep removes only job files of jobs older than the cutoff, one owner directory deep", () => {
  const root = mkdtempSync(join(scratch, "sweep-"));
  const cutoff = Date.now() - 7 * DAY;
  // Workspace pairs age by their exit file; a pair without one may still be running.
  writeFileSync(join(root, "bash-1.out"), "old"); writeFileSync(join(root, "bash-1.exit"), "0"); aged(join(root, "bash-1.exit"));
  writeFileSync(join(root, "bash-2.out"), "new"); writeFileSync(join(root, "bash-2.exit"), "0");
  writeFileSync(join(root, "bash-3.out"), "quiet"); aged(join(root, "bash-3.out")); writeFileSync(join(root, "bash-3.exit"), "0"); // finished recently
  writeFileSync(join(root, "bash-4.out"), "orphan"); aged(join(root, "bash-4.out")); // no exit file
  mkdirSync(join(root, "owner-1"));
  writeFileSync(join(root, "owner-1", "bash-5.log"), "old"); aged(join(root, "owner-1", "bash-5.log")); // no snapshot: by mtime
  const removed = sweepJobFiles(root, cutoff);
  assert.equal(removed, 3, "out and exit of bash-1, and bash-5.log; bash-4 (no exit file) is kept");
  assert.deepEqual(readdirSync(root).sort(), ["bash-2.exit", "bash-2.out", "bash-3.exit", "bash-3.out", "bash-4.out", "owner-1"]);
  assert.deepEqual(readdirSync(join(root, "owner-1")), []);
});

test("the sweep ages snapshots by finishedAt, keeps running jobs whole, and takes the recorded pair with them", () => {
  const root = mkdtempSync(join(scratch, "sweep-registry-"));
  const workspace = mkdtempSync(join(scratch, "ws-"));
  const jobsDir = join(workspace, ".pi-dsh", "jobs");
  mkdirSync(jobsDir, { recursive: true });
  const cutoff = Date.now() - 7 * DAY;
  const pair = (id: string) => {
    const outFile = join(jobsDir, `${id}.out`); const exitFile = join(jobsDir, `${id}.exit`);
    writeFileSync(outFile, "output"); writeFileSync(exitFile, "0");
    return { outFile, exitFile };
  };
  // Finished long ago but rewritten recently (restore rewrites snapshots): still removed, pair removed with it.
  const oldPair = pair("bash-old");
  snapshot(root, "bash-old", { ...oldPair, finishedAt: Date.now() - 10 * DAY });
  // Running with no exit file: kept whole however old its files look.
  const runningPair = { outFile: join(jobsDir, "bash-run.out"), exitFile: join(jobsDir, "bash-run.exit") };
  writeFileSync(runningPair.outFile, "so far"); aged(runningPair.outFile);
  const runningSnap = snapshot(root, "bash-run", { ...runningPair, status: "running" }); aged(runningSnap); aged(runningPair.outFile);
  writeFileSync(join(root, "bash-run.log"), "mirror"); aged(join(root, "bash-run.log"));
  // Finished recently with an mtime long ago: kept, and its .log ages with it.
  const recentSnap = snapshot(root, "bash-new", { finishedAt: Date.now() - DAY }); aged(recentSnap);
  writeFileSync(join(root, "bash-new.log"), "mirror"); aged(join(root, "bash-new.log"));
  writeFileSync(join(root, "bash-old.log"), "mirror"); // young mtime, but its snapshot is gone: follows it
  // A record is data, not a licence: a path outside .pi-dsh/jobs survives its snapshot's removal.
  const elsewhere = join(workspace, "elsewhere"); mkdirSync(elsewhere);
  const foreign = { outFile: join(elsewhere, "x.out"), exitFile: join(elsewhere, "x.exit") };
  writeFileSync(foreign.outFile, "keep"); writeFileSync(foreign.exitFile, "0");
  snapshot(root, "bash-foreign", { ...foreign, finishedAt: Date.now() - 10 * DAY });
  // Still marked running although the job finished: ages by its exit file, not by its start.
  const latePair = pair("bash-late"); writeFileSync(latePair.outFile, "so far"); aged(latePair.outFile);
  const lateSnap = snapshot(root, "bash-late", { ...latePair, status: "running" }); aged(lateSnap);
  const earlyPair = pair("bash-early"); aged(earlyPair.outFile);
  const earlySnap = snapshot(root, "bash-early", { ...earlyPair, status: "running" }); aged(earlySnap); aged(earlyPair.exitFile);
  const removed = sweepJobFiles(root, cutoff);
  assert.equal(removed, 8, "bash-old snapshot + pair + log, bash-foreign snapshot, bash-late kept, bash-early snapshot + pair");
  assert.deepEqual(readdirSync(root).sort(), ["bash-late.json", "bash-new.json", "bash-new.log", "bash-run.json", "bash-run.log"]);
  assert.deepEqual(readdirSync(jobsDir).sort(), ["bash-late.exit", "bash-late.out", "bash-run.out"], "the late job finished recently: its pair stays");
  assert.deepEqual(readdirSync(elsewhere).sort(), ["x.exit", "x.out"], "nothing outside pi-dsh-owned paths is unlinked");
});

test("readTail returns only the end of a file and drops a partial leading character", () => {
  const file = join(scratch, "tail.txt");
  writeFileSync(file, "x".repeat(100_000) + "é-终");
  assert.equal(readTail(file, 4), "xé-终");
  assert.equal(readTail(file, 100_000_000), "x".repeat(100_000) + "é-终");
  writeFileSync(file, "");
  assert.equal(readTail(file, 10), "");
  assert.equal(readTail(join(scratch, "absent.txt"), 10), "");
  assert.equal(readTail(file, 0), "");
  // A window that opens inside a 3-byte character yields no replacement character.
  writeFileSync(file, "终".repeat(10_000));
  const tail = readTail(file, 7);
  assert.equal(tail, "终".repeat(7));
  assert.ok(!tail.includes("\uFFFD"));
  // Bounded by maxChars, not by the file.
  writeFileSync(file, "y".repeat(1024 * 1024));
  assert.equal(readTail(file, 65_536).length, 65_536);
});

test("an aborted wait releases the job, so its settle notice still fires", async () => {
  const registry = new JobRegistry();
  const settled: string[] = [];
  registry.onSettle = (snap, info) => { settled.push(`${snap.id}:${snap.status}:awaited=${info.awaited}`); };
  const id = registry.start({ kind: "bash", label: "slow", owner: "o", run: async () => { await sleep(1000); } });
  const controller = new AbortController();
  const waiting = registry.output(id, "o", { wait: true, timeoutMs: 10_000, signal: controller.signal });
  await sleep(50);
  controller.abort();
  const started = Date.now();
  const r = await waiting;
  assert.ok(Date.now() - started < 500, "the aborted wait returned at once");
  assert.equal(r.job.status, "running", "the job itself is untouched");
  await sleep(1500);
  assert.deepEqual(settled, [`${id}:completed:awaited=false`], "the notice must fire for a job nobody waits on any more");
});

