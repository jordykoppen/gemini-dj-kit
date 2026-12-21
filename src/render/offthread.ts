/**
 * Runs `renderTransitionPcm` on a shared Bun Worker so the caller's event loop
 * (and any real-time audio clock on it) never stalls. One worker per process,
 * created on first use, holding the process open only while jobs are pending.
 *
 * If the worker can't start or dies (e.g. a bundled build where `worker.ts`
 * isn't on disk), the job is rendered inline instead: slower to the event
 * loop, but never a failed transition.
 */
import {
  type RenderablePlan,
  type RenderOptions,
  renderTransitionPcm,
} from "./transition.js";
import type { RenderJob, RenderReply } from "./worker.js";

interface Pending {
  resolve: (pcm: Float32Array) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** The DSP itself threw: inline would throw too, so surface it. */
class RenderError extends Error {}

// ref()/unref() are Bun extensions; hosts whose tsconfig pulls in the DOM
// `Worker` type don't see them, so call them structurally.
type Refable = { ref?: () => void; unref?: () => void };
const unref = (w: Worker) => (w as unknown as Refable).unref?.();
const ref = (w: Worker) => (w as unknown as Refable).ref?.();

let shared: { worker: Worker; pending: Map<number, Pending> } | null = null;
let nextId = 1;

function drop(err: Error): void {
  const s = shared;
  if (!s) return;
  shared = null;
  for (const p of s.pending.values()) {
    clearTimeout(p.timer);
    p.reject(err);
  }
  s.pending.clear();
  try {
    s.worker.terminate();
  } catch {
    // Already gone.
  }
}

function pool(): { worker: Worker; pending: Map<number, Pending> } {
  if (shared) return shared;
  const worker = new Worker(new URL("./worker.ts", import.meta.url).href);
  const pending = new Map<number, Pending>();
  const s = { worker, pending };
  worker.onmessage = (e: MessageEvent<RenderReply>) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    clearTimeout(p.timer);
    if (pending.size === 0) unref(worker);
    if ("pcm" in e.data) p.resolve(e.data.pcm);
    else p.reject(new RenderError(e.data.error));
  };
  worker.onerror = (e) => {
    if (shared === s) drop(new Error(`render worker: ${e.message}`));
  };
  unref(worker);
  shared = s;
  return s;
}

/** Stops the shared render worker (e.g. on shutdown). Pending jobs reject. */
export function stopRenderWorker(): void {
  drop(new Error("render worker stopped"));
}

/**
 * Like `renderTransitionPcm`, off the calling thread. `a` and `b` are
 * transferred to the worker, so don't use them after calling this.
 */
export async function renderTransitionPcmOffThread(
  plan: RenderablePlan,
  a: Float32Array,
  b: Float32Array,
  options: RenderOptions & { timeoutMs?: number },
): Promise<Float32Array> {
  // Keep copies only if we may need to fall back inline after a transfer.
  const keepA = a.slice();
  const keepB = b.slice();
  try {
    const s = pool();
    const id = nextId++;
    const timeoutMs = options.timeoutMs ?? 15_000;
    return await new Promise<Float32Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (shared === s) drop(new Error(`render worker timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      s.pending.set(id, { resolve, reject, timer });
      ref(s.worker);
      const job: RenderJob = {
        id,
        plan: { ...plan },
        a,
        b,
        sampleRate: options.sampleRate,
        gainA: options.gainA,
        gainB: options.gainB,
      };
      s.worker.postMessage(job, [a.buffer as ArrayBuffer, b.buffer as ArrayBuffer]);
    });
  } catch (err) {
    if (err instanceof RenderError) throw err;
    // The worker couldn't start, crashed or hung: render here instead.
    return renderTransitionPcm(plan, keepA, keepB, options);
  }
}
