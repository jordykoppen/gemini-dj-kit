import { describe, expect, test } from "bun:test";
import {
  analyzeWaveformEdge,
  camelotDistance,
  computeBpmMatchRates,
  type DjTrack,
  fallbackLivePlan,
  fallbackOutroPlan,
  livePlanFromJudgment,
  mapReverbAndFilter,
  type LiveMixScores,
  type OutroMixScores,
  outroPlanFromJudgment,
} from "../src/index.js";

const A: DjTrack = { id: "a", title: "A", artist: "X", durationSec: 240, bpm: 124, camelotKey: "8A", lufs: -9 };
const B: DjTrack = { id: "b", title: "B", artist: "Y", durationSec: 200, bpm: 126, camelotKey: "9A", lufs: -10 };

const outroScores = (over: Partial<OutroMixScores> = {}): OutroMixScores & { costUsd: number } => ({
  seamlessProb: 0.8,
  timbralClash: 0.1,
  harmonicCompat: 0.9,
  energyShift: 0,
  energyShiftScore: 2,
  mixStyle: "bass_swap",
  mixStyleProbabilities: {},
  outroStart: "last_14s",
  outroStartProbabilities: {},
  introCue: "cue_2s",
  introCueProbabilities: {},
  blendLength: "long_7s",
  blendLengthProbabilities: {},
  needsBassCutProb: 0.8,
  reverbWashScore: 1,
  reverbWash: 0.25,
  bpmMatchCleanProb: 0.7,
  confidence: 0.8,
  costUsd: 0.000213456789,
  ...over,
});

describe("math", () => {
  test("camelot distance", () => {
    expect(camelotDistance("8A", "8A")).toBe(0);
    expect(camelotDistance("8A", "8B")).toBe(1);
    expect(camelotDistance("12A", "1A")).toBe(1);
    expect(camelotDistance("1A", "7B")).toBe(7);
    expect(camelotDistance(null, "8A")).toBeNull();
    expect(camelotDistance("13A", "8A")).toBeNull();
  });

  test("bpm match meets in the middle and handles half time", () => {
    expect(computeBpmMatchRates(124, 126, true)).toEqual({
      bpmMatch: true,
      targetRateA: 1.008,
      startRateB: 0.992,
    });
    expect(computeBpmMatchRates(140, 70, true).bpmMatch).toBe(true);
    expect(computeBpmMatchRates(120, 140, true).bpmMatch).toBe(false);
    expect(computeBpmMatchRates(124, 126, false).bpmMatch).toBe(false);
    expect(computeBpmMatchRates(null, 126, true).bpmMatch).toBe(false);
  });

  test("reverb/filter mapping", () => {
    expect(mapReverbAndFilter("filter_wash", 4)).toEqual({ reverbPeakWet: 46, filterCutoffHz: 520 });
    expect(mapReverbAndFilter("phrase_kiss", 0)).toEqual({ reverbPeakWet: 0, filterCutoffHz: 2250 });
  });

  test("waveform edges: trailing silence and shape", () => {
    const peaks = [...Array(900).fill(0.5), ...Array(80).fill(0.3), ...Array(20).fill(0.01)];
    const e = analyzeWaveformEdge(peaks, 200, "outro");
    expect(e.silenceSec).toBeCloseTo(4, 0);
    expect(e.summary).toContain("trailing quiet");
    expect(analyzeWaveformEdge(null, 200, "intro").rms).toBe(0.25);
  });
});

describe("outro plans", () => {
  test("GD2 judgment -> concrete plan", () => {
    const plan = outroPlanFromJudgment({ from: A, to: B, judgment: outroScores(), latencyMs: 412.6 });
    expect(plan).toMatchObject({
      fromTrackId: "a",
      toTrackId: "b",
      style: "bass_swap",
      outroStartSec: 226,
      introCueSec: 2,
      durationSec: 7,
      bassSwapAt: 0.45,
      bpmMatch: true,
      targetRateA: 1.008,
      startRateB: 0.992,
      reverbPeakWet: 11.5,
      filterCutoffHz: 1488,
      source: "gd2_outro",
      costUsd: 0.000213,
      latencyMs: 413,
      gd2: { transitionStyle: "beatmatch_crossfade", seamlessProb: 0.8 },
    });
    expect(plan.djNote).toBe("GD2 Outro · Bass Swap · 7.0s from 3:46 → cue 2s");
  });

  test("clamps into the last 28s and to B's first quarter", () => {
    const shortB = { ...B, durationSec: 20 };
    const plan = outroPlanFromJudgment({
      from: { ...A, durationSec: 10 },
      to: shortB,
      judgment: outroScores({ outroStart: "last_26s", introCue: "cue_12s" }),
      latencyMs: 0,
    });
    expect(plan.outroStartSec).toBe(0);
    expect(plan.introCueSec).toBe(5);
  });

  test("fallback: beatmatchable, same-ish key -> bass swap or harmonic blend", () => {
    const peaks = Array(1000).fill(0.5);
    const plan = fallbackOutroPlan({ from: { ...A, waveformPeaks: peaks }, to: { ...B, waveformPeaks: peaks } });
    expect(plan.source).toBe("dsp_fallback");
    expect(plan.costUsd).toBe(0);
    expect(plan.style).toBe("bass_swap");
    expect(plan.bpmMatch).toBe(true);
    expect(plan.outroStartSec).toBeCloseTo(240 - 0.5 - plan.durationSec, 2);
  });

  test("fallback: clashing keys and loudness -> echo drop", () => {
    const plan = fallbackOutroPlan({
      from: { ...A, camelotKey: "1A", bpm: 90, lufs: -6 },
      to: { ...B, camelotKey: "7B", bpm: 140, lufs: -16 },
    });
    expect(plan.style).toBe("echo_drop");
    expect(plan.bpmMatch).toBe(false);
  });

  test("fallback with no metadata still yields a playable plan", () => {
    const plan = fallbackOutroPlan({ from: { id: "x", durationSec: 180 }, to: { id: "y", durationSec: 200 } });
    expect(plan.durationSec).toBeGreaterThan(1.5);
    expect(plan.outroStartSec).toBeGreaterThan(150);
  });
});

describe("live plans", () => {
  const liveScores = (over: Partial<LiveMixScores> = {}): LiveMixScores & { costUsd: number } => ({
    mixStyle: "filter_wash",
    mixStyleProbabilities: {},
    entryTiming: "wait_1_5s",
    entryTimingProbabilities: {},
    introCue: "cue_8s",
    introCueProbabilities: {},
    blendLength: "medium_4s",
    blendLengthProbabilities: {},
    needsBassCut: 0.2,
    reverbWashScore: 2,
    reverbWash: 0.5,
    bpmMatchClean: 0.3,
    confidence: 0.7,
    costUsd: 0.0001,
    ...over,
  });

  test("GD2 judgment -> plan starting after the entry delay", () => {
    const plan = livePlanFromJudgment({ from: A, to: B, currentTimeSec: 61, judgment: liveScores(), latencyMs: 300 });
    expect(plan).toMatchObject({
      style: "filter_wash",
      outroStartSec: 62.4,
      entryDelaySec: 1.4,
      introCueSec: 8,
      durationSec: 4.2,
      bassSwapAt: 0.55,
      bpmMatch: false,
      source: "gd2_live",
    });
  });

  test("fallback mixes out right at the playhead", () => {
    const plan = fallbackLivePlan({ from: A, to: B, currentTimeSec: 999 });
    expect(plan.outroStartSec).toBe(239.5);
    expect(plan.style).toBe("bass_swap");
    expect(plan.source).toBe("dsp_live_fallback");
  });
});
