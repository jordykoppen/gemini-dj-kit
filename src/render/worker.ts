/**
 * Worker entry for off-thread rendering (see `offthread.ts`). The transition
 * DSP is 50-100 ms of solid CPU per 10 s blend; hosts with a real-time clock
 * (a voice connection sending a packet every 20 ms) must not run it inline.
 */
import { type RenderablePlan, renderTransitionPcm } from "./transition.js";

declare const self: Worker;

export interface RenderJob {
  id: number;
  plan: RenderablePlan;
  a: Float32Array;
  b: Float32Array;
  sampleRate: number;
  gainA?: number;
  gainB?: number;
}

export type RenderReply = { id: number; pcm: Float32Array } | { id: number; error: string };

self.onmessage = (e: MessageEvent<RenderJob>) => {
  const { id, plan, a, b, sampleRate, gainA, gainB } = e.data;
  try {
    const pcm = renderTransitionPcm(plan, a, b, { sampleRate, gainA, gainB });
    self.postMessage({ id, pcm } satisfies RenderReply, [pcm.buffer as ArrayBuffer]);
  } catch (err) {
    self.postMessage({ id, error: err instanceof Error ? err.message : String(err) } satisfies RenderReply);
  }
};
