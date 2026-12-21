/**
 * Offline transition renderer.
 *
 * Executes a `MixPlan` over two decoded PCM segments: equal-power gains,
 * 135 Hz low-shelf bass swap, 1.15 kHz mid carve, swept low/high-pass, and a
 * hall reverb with a wet/dry crossfade. The same automation can be run live
 * by a native dual-deck player; hosts without one (a Discord bot, a TTS
 * pipeline) render the overlap here and splice it between "A up to
 * outroStartSec" and "B from resumeToAtSec".
 *
 * Known gap: tempo matching is approximated by a constant `atempo` at the
 * average of each deck's ramp (applied while decoding), not a continuous ramp.
 * Over a <= 10s blend within ±5% that's inaudible in practice.
 */
import type { MixStyle } from "../gd2/types.js";
import type { MixPlanCore } from "../plan/types.js";
import { Biquad, clamp, HallReverb, logSweep, smoothstep } from "./dsp.js";

export const STEREO = 2;

/** The subset of a plan the renderer reads. Works for both outro and live plans. */
export type RenderablePlan = Pick<
  MixPlanCore,
  | "style"
  | "outroStartSec"
  | "introCueSec"
  | "durationSec"
  | "bassSwapAt"
  | "bpmMatch"
  | "targetRateA"
  | "startRateB"
  | "reverbPeakWet"
  | "filterCutoffHz"
>;

export interface DeckRates {
  /** Constant tempo applied to A's overlap segment. */
  rateA: number;
  /** Constant tempo applied to B's overlap segment. */
  rateB: number;
}

/** Average tempo per deck across the blend (1.0 when not beatmatching). */
export function deckRates(plan: RenderablePlan): DeckRates {
  if (!plan.bpmMatch || plan.style === "phrase_kiss") return { rateA: 1, rateB: 1 };
  const targetA = clamp(plan.targetRateA, 0.95, 1.05);
  const startB = clamp(plan.startRateB, 0.95, 1.05);
  return { rateA: (1 + targetA) / 2, rateB: (startB + 1) / 2 };
}

export interface TransitionSchedule {
  /** Play A untouched from wherever it is up to here. */
  playAUntilSec: number;
  /** Then the rendered overlap, this long. */
  transitionSec: number;
  /** Source span of A consumed by the overlap (`durationSec * rateA`). */
  aSourceSec: number;
  /** Where B's overlap segment starts (the plan's cue). */
  bStartSec: number;
  /** Then continue B at native rate from here. */
  resumeToAtSec: number;
}

export function transitionSchedule(plan: RenderablePlan): TransitionSchedule {
  const { rateA, rateB } = deckRates(plan);
  const d = Math.max(0, plan.durationSec);
  return {
    playAUntilSec: plan.outroStartSec,
    transitionSec: d,
    aSourceSec: d * rateA,
    bStartSec: plan.introCueSec,
    resumeToAtSec: plan.introCueSec + d * rateB,
  };
}

export interface RenderOptions {
  sampleRate: number;
  /** Linear gain for A (e.g. loudness normalization). Default 1. */
  gainA?: number;
  /** Linear gain for B. Default 1. */
  gainB?: number;
}

/** Gain that brings a track at `lufs` to `targetLufs`, clamped to ±12 dB. */
export function loudnessGain(lufs: number | null | undefined, targetLufs: number): number {
  if (lufs == null || !Number.isFinite(lufs)) return 1;
  return 10 ** (clamp(targetLufs - lufs, -12, 12) / 20);
}

interface DeckState {
  low: [Biquad, Biquad];
  mid: [Biquad, Biquad];
  filter: [Biquad, Biquad];
}

function deck(sampleRate: number): DeckState {
  const pair = (): [Biquad, Biquad] => [new Biquad(sampleRate), new Biquad(sampleRate)];
  return { low: pair(), mid: pair(), filter: pair() };
}

interface Automation {
  lowA: number;
  lowB: number;
  midA: number;
  filterA: { kind: "lowpass" | "highpass"; freq: number; q: number } | null;
  wetPct: number;
  volA: number;
  volB: number;
}

/** Per-style FX automation at blend progress `t` in [0, 1]. */
export function automationAt(plan: RenderablePlan, t: number): Automation {
  const angle = t * (Math.PI / 2);
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const a: Automation = {
    lowA: 0,
    lowB: 0,
    midA: 0,
    filterA: null,
    wetPct: 0,
    volA: cos,
    volB: sin,
  };
  const style: MixStyle = plan.style;

  switch (style) {
    case "bass_swap": {
      const swapAt = clamp(plan.bassSwapAt, 0.12, 0.88);
      const w = smoothstep(swapAt - 0.1, swapAt + 0.1, t);
      a.lowA = -24 * w;
      a.lowB = -22 * (1 - w);
      const peak = Math.min(15, Math.max(0, plan.reverbPeakWet));
      if (peak > 0.5) a.wetPct = peak * smoothstep(0.25, 1, t);
      break;
    }
    case "filter_wash": {
      const end = clamp(plan.filterCutoffHz, 420, 3400);
      a.filterA = { kind: "lowpass", freq: logSweep(18000, end, smoothstep(0, 0.95, t)), q: 1.0 };
      a.wetPct = clamp(plan.reverbPeakWet, 12, 48) * t ** 0.85;
      break;
    }
    case "harmonic_blend": {
      a.midA = -4.5 * Math.sin(clamp(t, 0, 1) * Math.PI * 0.85);
      const airEnd = clamp(Math.max(plan.filterCutoffHz, 6500), 6500, 14000);
      a.filterA = { kind: "lowpass", freq: logSweep(18000, airEnd, t), q: Math.SQRT1_2 };
      const peak = Math.min(22, Math.max(0, plan.reverbPeakWet));
      if (peak > 0.5) a.wetPct = peak * smoothstep(0.1, 0.92, t);
      break;
    }
    case "echo_drop": {
      const end = clamp(plan.filterCutoffHz, 700, 2200);
      const peak = clamp(plan.reverbPeakWet, 20, 48);
      if (t <= 0.65) {
        const p = t / 0.65;
        a.filterA = { kind: "highpass", freq: logSweep(90, end, p), q: 1.0 };
        a.wetPct = peak * p;
        a.volA = 1 - 0.42 * p;
        a.volB = smoothstep(0.56, 0.68, t);
      } else {
        const tail = (t - 0.65) / 0.35;
        a.filterA = { kind: "highpass", freq: end, q: 1.0 };
        a.wetPct = peak;
        a.volA = 0.58 * (1 - smoothstep(0, 0.85, tail));
        a.volB = smoothstep(0.56, 0.72, t);
      }
      break;
    }
    case "phrase_kiss": {
      a.lowA = -6 * smoothstep(0.35, 1, t);
      break;
    }
  }
  return a;
}

const BLOCK = 32;
const REVERB_WET_GAIN = 3;

/**
 * Renders the overlap. `a` and `b` are interleaved stereo Float32 PCM of the
 * overlap segments (already tempo-adjusted); the shorter one is zero-padded.
 * Returns interleaved stereo PCM of `durationSec * sampleRate` frames.
 */
export function renderTransitionPcm(
  plan: RenderablePlan,
  a: Float32Array,
  b: Float32Array,
  options: RenderOptions,
): Float32Array {
  const sr = options.sampleRate;
  const frames = Math.max(1, Math.round(Math.max(0, plan.durationSec) * sr));
  const out = new Float32Array(frames * STEREO);
  const gainA = options.gainA ?? 1;
  const gainB = options.gainB ?? 1;
  const dA = deck(sr);
  const dB = deck(sr);
  const reverb = new HallReverb(sr);

  for (let start = 0; start < frames; start += BLOCK) {
    const end = Math.min(frames, start + BLOCK);
    const t = frames > 1 ? start / (frames - 1) : 1;
    const au = automationAt(plan, t);

    for (let ch = 0; ch < STEREO; ch += 1) {
      dA.low[ch]!.set({ kind: "lowshelf", freq: 135, gainDb: au.lowA });
      dA.mid[ch]!.set({ kind: "peaking", freq: 1150, gainDb: au.midA, q: 1.2 });
      if (au.filterA) dA.filter[ch]!.set(au.filterA);
      dB.low[ch]!.set({ kind: "lowshelf", freq: 135, gainDb: au.lowB });
    }
    const wet = clamp(au.wetPct, 0, 100) / 100;

    for (let i = start; i < end; i += 1) {
      let aL = (a[i * 2] ?? 0) * gainA;
      let aR = (a[i * 2 + 1] ?? 0) * gainA;
      aL = dA.mid[0]!.process(dA.low[0]!.process(aL));
      aR = dA.mid[1]!.process(dA.low[1]!.process(aR));
      if (au.filterA) {
        aL = dA.filter[0]!.process(aL);
        aR = dA.filter[1]!.process(aR);
      }
      // The reverb always runs so its tail is continuous when the wet mix rises.
      const [rL, rR] = reverb.process(aL, aR);
      aL = aL * (1 - wet) + rL * REVERB_WET_GAIN * wet;
      aR = aR * (1 - wet) + rR * REVERB_WET_GAIN * wet;

      const bL = dB.low[0]!.process((b[i * 2] ?? 0) * gainB);
      const bR = dB.low[1]!.process((b[i * 2 + 1] ?? 0) * gainB);

      out[i * 2] = aL * au.volA + bL * au.volB;
      out[i * 2 + 1] = aR * au.volA + bR * au.volB;
    }
  }
  return out;
}
