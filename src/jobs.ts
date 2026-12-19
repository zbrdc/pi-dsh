/** Unified background-job registry (dsh ctx.jobs): one registry for bash, PTY sends,
 * subagent activations, and workflow runs. Process-local, as in dsh jobs-local. */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync, unlinkSync, writeFileSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { OutputRing } from "./core.ts";

export type JobStatus = "running" | "completed" | "failed" | "killed";
export interface JobSnapshot {
  id: string; kind: string; label: string; status: JobStatus;
  progress?: string; result?: string; startedAt: number; finishedAt?: number;
  outFile?: string; exitFile?: string;
  /** Why a killed job was cancelled; present only when it settled as killed. */
  detail?: string;
}
export interface JobHandle {
  append(text: string): void;
  updateProgress(text: string): void;
  signal: AbortSignal;
}
interface Job {
  snap: JobSnapshot; ring: OutputRing; owner: string;
  cancel: (reason?: string) => void; controller: AbortController;
  awaited: boolean; killRequested: boolean; killReason?: string; resultDelivered: boolean;
  done: Promise<void>; settleWaiters: Array<() => void>;
}

let seq = 0;
export class JobRegistry {
  private jobs = new Map<string, Job>();
  private persistRoot: string | undefined;
  /** Enable snapshot/output persistence under root/<owner>/<job>.{json,log}. */
  setPersistRoot(root: string): void { this.persistRoot = root; }
  private dirFor(owner: string): string | undefined {
    if (!this.persistRoot) return undefined;
    const dir = join(this.persistRoot, owner.replace(/[^A-Za-z0-9_-]/g, "_"));
    mkdirSync(dir, { recursive: true });
    return dir;
  }
  private writeSnapshot(job: Job): void {
    try {
      const dir = this.dirFor(job.owner); if (!dir) return;
      writeFileSync(join(dir, `${job.snap.id}.json`), JSON.stringify({ snap: job.snap, owner: job.owner }), "utf8");
    } catch { /* persistence is best-effort beside the live registry */ }
  }
  /** Reload settled jobs for an owner; running-at-exit jobs reconcile from exitFile or fail honestly. */
  restore(owner: string): void {
    const dir = this.dirFor(owner); if (!dir || !existsSync(dir)) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      try {
        const { snap } = JSON.parse(readFileSync(join(dir, file), "utf8")) as { snap: JobSnapshot };
        if (this.jobs.has(snap.id)) continue;
        const ring = new OutputRing();
        const source = snap.outFile && existsSync(snap.outFile) ? snap.outFile : join(dir, `${snap.id}.log`);
        if (existsSync(source)) ring.append(readFileSync(source, "utf8").slice(-256 * 1024));
        if (snap.status === "running") {
          if (snap.exitFile && existsSync(snap.exitFile)) { snap.status = "completed"; ring.append(`\n[recovered after restart; exit ${readFileSync(snap.exitFile, "utf8").trim()}]\n`); }
          else { snap.status = "failed"; ring.append("\n[pi exited while this job was running; outcome unknown]\n"); }
          snap.finishedAt = Date.now();
        }
        const controller = new AbortController();
        const job: Job = { snap, ring, owner, controller, cancel: () => controller.abort(), awaited: true, killRequested: false, resultDelivered: false, done: Promise.resolve(), settleWaiters: [] };
        this.jobs.set(snap.id, job);
        this.writeSnapshot(job);
      } catch { /* one unreadable record must not block the rest */ }
    }
  }
  onSettle: ((snap: JobSnapshot, info: { awaited: boolean; killRequested: boolean; owner: string }) => void) | undefined;

  start(opts: {
    kind: string; label: string; owner: string;
    durable?: { outFile: string; exitFile: string };
    run: (handle: JobHandle) => Promise<{ result?: string } | void>;
  }): string {
    const id = `${opts.kind}-${++seq}`;
    const controller = new AbortController();
    const job: Job = {
      snap: { id, kind: opts.kind, label: opts.label, status: "running", startedAt: Date.now(), outFile: opts.durable?.outFile, exitFile: opts.durable?.exitFile },
      ring: new OutputRing(), owner: opts.owner, controller,
      cancel: () => controller.abort(), awaited: false, killRequested: false,
      resultDelivered: false, done: Promise.resolve(), settleWaiters: [],
    };
    this.jobs.set(id, job);
    this.writeSnapshot(job);
    const dir = this.dirFor(opts.owner);
    const logFile = dir ? join(dir, `${id}.log`) : undefined;
    const handle: JobHandle = {
      append: (t) => { job.ring.append(t); if (logFile) { try { appendFileSync(logFile, t, "utf8"); } catch { /* mirror only */ } } },
      updateProgress: (t) => { job.snap.progress = t; },
      signal: controller.signal,
    };
    job.done = (async () => {
      try {
        const out = await opts.run(handle);
        if (out?.result !== undefined) job.snap.result = out.result;
        job.snap.status = controller.signal.aborted ? "killed" : "completed";
      } catch (err) {
        job.snap.status = controller.signal.aborted ? "killed" : "failed";
        job.ring.append(`\n[error: ${err instanceof Error ? err.message : String(err)}]\n`);
      } finally {
        // The reason describes a kill that landed; a job that outran its kill request keeps no detail.
        if (job.snap.status === "killed") job.snap.detail = job.killReason ?? "cancelled";
        job.snap.finishedAt = Date.now();
        this.writeSnapshot(job);
        for (const wake of job.settleWaiters) wake();
        job.settleWaiters = [];
        this.onSettle?.({ ...job.snap }, { awaited: job.awaited, killRequested: job.killRequested, owner: job.owner });
      }
    })();
    return id;
  }

  list(owner: string): JobSnapshot[] {
    return [...this.jobs.values()].filter((j) => j.owner === owner).map((j) => ({ ...j.snap }));
  }
  hasRunning(owner: string): boolean {
    return [...this.jobs.values()].some((j) => j.owner === owner && j.snap.status === "running");
  }
  get(id: string, owner: string): Job | undefined {
    const job = this.jobs.get(id);
    return job && job.owner === owner ? job : undefined;
  }
  /** With `wait`, blocks until the job settles, the timeout passes, or `signal` aborts; the job keeps running in every case. */
  async output(id: string, owner: string, opts?: { wait?: boolean; timeoutMs?: number; signal?: AbortSignal }): Promise<{ text: string; job: JobSnapshot }> {
    const job = this.get(id, owner);
    if (!job) throw new Error(`unknown job: ${id}`);
    if (opts?.wait && job.snap.status === "running") {
      job.awaited = true;
      await this.waitForSettle(job, Math.min(opts.timeoutMs ?? 30_000, 600_000), opts.signal);
      // A caller that stopped waiting while the job still runs (a foreground command
      // promoted past its timeout, or a job_output wait that ran out) no longer holds
      // the result, so the settle notice must reach the model when the job ends.
      // The aborted case stays awaited because the one caller that aborts a wait (the bash tool)
      // kills the job next and a kill suppresses the notice anyway; a caller that aborts a wait
      // without killing must release the job itself.
      if (job.snap.status === "running" && !opts.signal?.aborted) job.awaited = false;
    }
    let text = job.ring.readNew();
    if (job.snap.status !== "running" && job.snap.result !== undefined && !job.resultDelivered) {
      job.resultDelivered = true;
      text += (text ? "\n" : "") + job.snap.result;
    }
    return { text: `${text}\n[status: ${job.snap.status}${job.snap.detail ? ` (${job.snap.detail})` : ""}]`, job: { ...job.snap } };
  }
  private async waitForSettle(job: Job, timeoutMs: number, signal: AbortSignal | undefined): Promise<void> {
    let wake!: () => void;
    const woken = new Promise<void>((resolve) => { wake = resolve; });
    job.settleWaiters.push(wake);
    const timer = setTimeout(wake, timeoutMs);
    if (signal?.aborted) wake(); else signal?.addEventListener("abort", wake, { once: true });
    try { await woken; }
    finally { clearTimeout(timer); signal?.removeEventListener("abort", wake); }
  }
  async kill(id: string, owner: string, reason?: string): Promise<{ outcome: string; job: JobSnapshot }> {
    const job = this.get(id, owner);
    if (!job) throw new Error(`unknown job: ${id}`);
    if (job.snap.status !== "running") return { outcome: "already-finished", job: { ...job.snap } };
    job.killRequested = true;
    job.killReason = reason?.trim() || undefined;
    job.cancel(reason);
    await job.done;
    return { outcome: "cancellation-requested", job: { ...job.snap } };
  }
  /** Cancel running jobs of an owner (session teardown). Durable file-backed jobs
   * survive a process exit when keepDurable is set, so restart can reconcile them. */
  async disposeOwner(owner: string, opts?: { keepDurable?: boolean }): Promise<void> {
    const running = [...this.jobs.values()].filter((j) => j.owner === owner && j.snap.status === "running" && !(opts?.keepDurable && j.snap.exitFile));
    for (const job of running) { job.killReason = "session ended"; job.cancel(); }
    await Promise.allSettled(running.map((j) => j.done));
  }
}

/** The last `maxChars` characters of a UTF-8 file, reading only its end; "" when it is absent or empty. */
export function readTail(path: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  let fd: number | undefined;
  try {
    const { size } = statSync(path);
    if (size === 0) return "";
    const wanted = Math.min(size, maxChars * 4);
    const buf = Buffer.alloc(wanted);
    fd = openSync(path, "r");
    let n = 0;
    // read(2) may return fewer bytes than asked (FUSE, NFS): keep reading until the window is full or the file ends.
    while (n < wanted) { const k = readSync(fd, buf, n, wanted - n, size - wanted + n); if (k === 0) break; n += k; }
    // A read that starts inside a multi-byte character begins with continuation bytes; drop them.
    let start = 0;
    while (start < n && (buf[start] & 0xc0) === 0x80) start++;
    return buf.subarray(start, n).toString("utf8").slice(-maxChars);
  } catch { return ""; } finally { if (fd !== undefined) closeSync(fd); }
}

const JOB_FILE = /\.(json|log|out|exit)$/;
/** A pi-dsh-owned durable path (<any>/.pi-dsh/jobs/<file>), the only kind a snapshot may take with it. */
const OWNED_JOB_FILE = /[\\/]\.pi-dsh[\\/]jobs[\\/][^\\/]+$/;
function mtimeMsOr(path: string): number | undefined { try { return statSync(path).mtimeMs; } catch { return undefined; } }
function unlinkIfPresent(path: string): boolean { try { unlinkSync(path); return true; } catch { return false; } }
interface SettledRecord { finishedAt?: number; status?: string; exitFile?: unknown }
/** When the job settled, for the cutoff: `finishedAt`, else the mtime of its exit file (a snapshot still marked
 * running whose job has finished), else the file's own mtime. Undefined while the job may still be running. */
function settleAge(record: SettledRecord | undefined, file: string): number | undefined {
  const exitMtime = typeof record?.exitFile === "string" ? mtimeMsOr(record.exitFile) : undefined;
  if (record?.status === "running" && exitMtime === undefined) return undefined;
  return record?.finishedAt ?? exitMtime ?? mtimeMsOr(file);
}

/** Delete the durable job files under `dir` (two levels: the registry keeps one directory per owner) of
 * jobs that finished before `cutoffMs`; returns how many files were removed. Snapshots age by their
 * `finishedAt` (mtime when unreadable) and take their recorded `.out`/`.exit` pair and `.log` mirror with
 * them; a `.log` ages with its snapshot. A job that may still be running is kept whole: an `.out` without
 * its `.exit` (never settled), a `running` snapshot, and its `.log`. */
export function sweepJobFiles(dir: string, cutoffMs: number): number {
  let removed = 0;
  const visit = (current: string, depth: number): void => {
    let entries: Dirent[];
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    const snapshots = new Map<string, SettledRecord & { outFile?: unknown }>();
    // Settle times are read before anything is unlinked: a pair's .exit must still be visible when its .out is judged.
    const settledAt = new Map<string, number | undefined>();
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) { if (depth < 2) visit(full, depth + 1); continue; }
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".exit")) settledAt.set(entry.name.slice(0, -".exit".length), mtimeMsOr(full));
      if (!entry.name.endsWith(".json")) continue;
      const stem = entry.name.slice(0, -".json".length);
      let snap: { snap?: SettledRecord & { outFile?: unknown } } | undefined;
      try { snap = JSON.parse(readFileSync(full, "utf8")); } catch { /* judged by mtime below */ }
      const record = snap?.snap;
      snapshots.set(stem, record ?? {});
      const age = settleAge(record, full);
      if (age === undefined || age >= cutoffMs) continue;
      if (!unlinkIfPresent(full)) continue;
      removed++;
      // Only pi-dsh-owned paths: a record is data, never a licence to unlink anywhere.
      for (const recorded of [record?.outFile, record?.exitFile]) if (typeof recorded === "string" && OWNED_JOB_FILE.test(recorded) && unlinkIfPresent(recorded)) removed++;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (!entry.isFile()) continue;
      const match = JOB_FILE.exec(entry.name);
      if (!match || match[1] === "json") continue;
      const stem = entry.name.slice(0, -match[0].length);
      if (match[1] === "out" || match[1] === "exit") {
        // A pair ages by its exit file: it is written when the job settles, and without it the job may still run.
        const settled = settledAt.get(stem);
        if (settled === undefined || settled >= cutoffMs) continue;
      } else {
        // The mirror ages with its snapshot (same settle time), or by mtime when no snapshot is left.
        const age = settleAge(snapshots.get(stem), full);
        if (age === undefined || age >= cutoffMs) continue;
      }
      if (unlinkIfPresent(full)) removed++;
    }
  };
  visit(dir, 0);
  return removed;
}
