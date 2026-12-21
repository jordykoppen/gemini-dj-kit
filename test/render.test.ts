import { describe, expect, test } from "bun:test";
import {
  automationAt,
  deckRates,
  loudnessGain,
  type MixStyle,
  pcmToWav,
  type RenderablePlan,
  renderTransitionPcm,
  transitionSchedule,
} from "../src/index.js";

const SR = 8000;

function plan(style: MixStyle, over: Partial<RenderablePlan> = {}): RenderablePlan {
  return {
    style,
    outroStartSec: 100,
    introCueSec: 2,
    durationSec: 2,
    bassSwapAt: 0.5,
    bpmMatch: false,
    targetRateA: 1,
    startRateB: 1,
    reverbPeakWet: 20,
    filterCutoffHz: 900,
    ...over,
  };
}

function tone(freq: number, seconds: number, amp = 0.5): Float32Array {
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n * 2);
  for (let i = 0; i < n; i += 1) {
    const v = amp * Math.sin((2 * Math.PI * freq * i) / SR);
    out[i * 2] = v;
    out[i * 2 + 1] = v;
  }
  return out;
}

function rms(pcm: Float32Array, fromFrame: number, toFrame: number): number {
  let s = 0;
  let n = 0;
  for (let i = fromFrame; i < toFrame; i += 1) {
    const v = pcm[i * 2] ?? 0;
    s += v * v;
    n += 1;
  }
  return Math.sqrt(s / Math.max(1, n));
}

describe("automation", () => {
  test("equal-power endpoints for crossfade styles", () => {
    for (const style of ["bass_swap", "filter_wash", "harmonic_blend", "phrase_kiss"] as const) {
      const start = automationAt(plan(style), 0);
      const end = automationAt(plan(style), 1);
      expect(start.volA).toBeCloseTo(1);
      expect(start.volB).toBeCloseTo(0);
      expect(end.volA).toBeCloseTo(0);
      expect(end.volB).toBeCloseTo(1);
    }
  });

  test("bass swap trades the low shelf around bassSwapAt", () => {
    const p = plan("bass_swap", { bassSwapAt: 0.5 });
    expect(automationAt(p, 0).lowA).toBeCloseTo(0);
    expect(automationAt(p, 0).lowB).toBeCloseTo(-22);
    expect(automationAt(p, 1).lowA).toBeCloseTo(-24);
    expect(automationAt(p, 1).lowB).toBeCloseTo(0);
  });

  test("echo drop: B drops in late, A high-passed with full reverb tail", () => {
    const p = plan("echo_drop", { reverbPeakWet: 10 });
    expect(automationAt(p, 0.3).volB).toBe(0);
    expect(automationAt(p, 0.9).volB).toBeCloseTo(1);
    expect(automationAt(p, 0.9).filterA?.kind).toBe("highpass");
    expect(automationAt(p, 0.9).wetPct).toBe(20);
  });
});

describe("renderTransitionPcm", () => {
  test("starts as A, ends as B, exact length", () => {
    const a = tone(440, 2);
    const b = tone(660, 2, 0.25);
    const out = renderTransitionPcm(plan("phrase_kiss"), a, b, { sampleRate: SR });
    expect(out.length).toBe(2 * SR * 2);
    const n = SR * 2;
    expect(rms(out, 0, 200)).toBeCloseTo(rms(a, 0, 200), 1);
    expect(rms(out, n - 200, n)).toBeCloseTo(rms(b, n - 200, n), 1);
    expect(Number.isFinite(rms(out, 0, n))).toBe(true);
  });

  test("bass swap keeps B's sub out early on", () => {
    const a = new Float32Array(SR * 2 * 2);
    const b = tone(50, 2);
    const swapped = renderTransitionPcm(plan("bass_swap", { reverbPeakWet: 0 }), a, b, { sampleRate: SR });
    const plain = renderTransitionPcm(plan("phrase_kiss"), a, b, { sampleRate: SR });
    const window: [number, number] = [Math.round(SR * 0.6), Math.round(SR * 0.7)];
    expect(rms(swapped, ...window)).toBeLessThan(rms(plain, ...window) * 0.3);
  });

  test("short input segments are zero-padded, gains apply", () => {
    const out = renderTransitionPcm(plan("phrase_kiss"), tone(440, 0.5), tone(440, 0.5), {
      sampleRate: SR,
      gainA: 0,
      gainB: 0,
    });
    expect(rms(out, 0, SR * 2)).toBe(0);
  });
});

describe("schedule and helpers", () => {
  test("beatmatched plans stretch segments by the average rate", () => {
    const p = plan("bass_swap", { bpmMatch: true, targetRateA: 1.02, startRateB: 0.98, durationSec: 8 });
    expect(deckRates(p)).toEqual({ rateA: 1.01, rateB: 0.99 });
    const s = transitionSchedule(p);
    expect(s.playAUntilSec).toBe(100);
    expect(s.aSourceSec).toBeCloseTo(8.08);
    expect(s.resumeToAtSec).toBeCloseTo(2 + 7.92);
    expect(deckRates({ ...p, style: "phrase_kiss" })).toEqual({ rateA: 1, rateB: 1 });
  });

  test("loudness gain", () => {
    expect(loudnessGain(-8, -14)).toBeCloseTo(10 ** (-6 / 20));
    expect(loudnessGain(null, -14)).toBe(1);
    expect(loudnessGain(-40, -14)).toBeCloseTo(10 ** (12 / 20));
  });

  test("pcmToWav header", () => {
    const wav = pcmToWav(new Float32Array([0, 1, -1, 0.5]), 48000);
    const v = new DataView(wav.buffer);
    expect(new TextDecoder().decode(wav.slice(0, 4))).toBe("RIFF");
    expect(v.getUint32(24, true)).toBe(48000);
    expect(v.getUint32(40, true)).toBe(8);
    expect(v.getInt16(46, true)).toBe(0x7fff);
    expect(v.getInt16(48, true)).toBe(-0x8000);
  });
});
