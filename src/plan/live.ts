/**
 * Mid-song ("skip") mix planning: the listener pressed Next at `currentTimeSec`
 * and the DJ has to leave A now, not at its outro.
 */
import type {
  LiveMixBlendLength,
  LiveMixEntryTiming,
  LiveMixIntroCue,
  LiveMixScores,
  MixStyle,
} from "../gd2/types.js";
import {
  camelotDistance,
  clampNumber,
  computeBpmMatchRates,
  getEffectiveBpmDiffRatio,
  roundTo,
} from "./math.js";
import { buildMixNote, mapReverbAndFilter } from "./outro.js";
import type { DjTrack, LiveMixPlan } from "./types.js";
import { analyzeWaveformEdge } from "./waveform.js";

export const LIVE_MIX_ENTRY_DELAY_SEC: Record<LiveMixEntryTiming, number> = {
  immediate: 0.0,
  wait_1_5s: 1.4,
  wait_3s: 2.8,
};

export const LIVE_MIX_INTRO_CUE_SEC: Record<LiveMixIntroCue, number> = {
  cue_0s: 0.0,
  cue_2s: 2.0,
  cue_5s: 5.0,
  cue_8s: 8.0,
};

export const LIVE_MIX_DURATION_SEC: Record<LiveMixBlendLength, number> = {
  tight_2s: 2.2,
  medium_4s: 4.2,
  long_7s: 7.0,
};

export interface LiveMixWindow {
  /** Playhead clamped into A. */
  safeCurrentTime: number;
  /** Clip of A sent to Decision 2: starts 1.5s before the playhead, 4..12s long. */
  windowStart: number;
  windowDur: number;
  /** Playhead position inside that clip. */
  playheadOffset: number;
  /** Length of B's intro clip (4..15s). */
  introDur: number;
  /** Latest cue point allowed in B. */
  maxIntroCue: number;
}

export function liveMixWindow(from: DjTrack, to: DjTrack, currentTimeSec: number): LiveMixWindow {
  const durA = Math.max(0, from.durationSec);
  const durB = Math.max(0, to.durationSec);
  const safeCurrentTime =
    durA > 0 ? clampNumber(currentTimeSec, 0, Math.max(0, durA - 0.5)) : currentTimeSec;
  const windowStart = Math.max(0, safeCurrentTime - 1.5);
  const windowDur = durA > 0 ? Math.min(12, Math.max(4, durA - windowStart)) : 12;
  return {
    safeCurrentTime,
    windowStart,
    windowDur,
    playheadOffset: clampNumber(safeCurrentTime - windowStart, 0, windowDur),
    introDur: durB > 0 ? Math.min(15, Math.max(4, durB)) : 15,
    maxIntroCue: Math.max(0, Math.min(14, durB > 0 ? durB * 0.22 : 14)),
  };
}

export function livePlanFromJudgment(params: {
  from: DjTrack;
  to: DjTrack;
  currentTimeSec: number;
  judgment: LiveMixScores & { costUsd: number };
  latencyMs: number;
}): LiveMixPlan {
  const { from, to, judgment } = params;
  const durA = from.durationSec;
  const win = liveMixWindow(from, to, params.currentTimeSec);

  const entryDelaySec = LIVE_MIX_ENTRY_DELAY_SEC[judgment.entryTiming];
  const rawOutroStart = win.safeCurrentTime + entryDelaySec;
  const outroStartSec = roundTo(
    durA > 0 ? clampNumber(rawOutroStart, 0, Math.max(0, durA - 0.5)) : rawOutroStart,
    2,
  );
  const introCueSec = roundTo(
    clampNumber(LIVE_MIX_INTRO_CUE_SEC[judgment.introCue], 0, win.maxIntroCue),
    2,
  );
  const durationSec = LIVE_MIX_DURATION_SEC[judgment.blendLength];
  const rates = computeBpmMatchRates(from.bpm, to.bpm, judgment.bpmMatchClean >= 0.55);
  const { reverbPeakWet, filterCutoffHz } = mapReverbAndFilter(
    judgment.mixStyle,
    judgment.reverbWashScore,
  );

  return {
    fromTrackId: from.id,
    toTrackId: to.id,
    style: judgment.mixStyle,
    outroStartSec,
    entryDelaySec,
    introCueSec,
    durationSec,
    bassSwapAt: judgment.needsBassCut >= 0.6 ? 0.45 : 0.55,
    bpmMatch: rates.bpmMatch,
    targetRateA: rates.targetRateA,
    startRateB: rates.startRateB,
    reverbPeakWet,
    filterCutoffHz,
    djNote: buildMixNote("GD2 Live", judgment.mixStyle, durationSec, outroStartSec, introCueSec),
    source: "gd2_live",
    costUsd: roundTo(Math.max(0, judgment.costUsd), 6),
    latencyMs: Math.max(0, Math.round(params.latencyMs)),
  };
}

export function fallbackLivePlan(params: {
  from: DjTrack;
  to: DjTrack;
  currentTimeSec: number;
  latencyMs?: number;
}): LiveMixPlan {
  const { from, to } = params;
  const win = liveMixWindow(from, to, params.currentTimeSec);
  const outroEdge = analyzeWaveformEdge(from.waveformPeaks, from.durationSec, "outro");
  const introEdge = analyzeWaveformEdge(to.waveformPeaks, to.durationSec, "intro");
  const bpmRel = getEffectiveBpmDiffRatio(from.bpm, to.bpm);
  const camDist = camelotDistance(from.camelotKey, to.camelotKey);
  const canBeatmatch = Boolean(bpmRel && bpmRel.diffRatio <= 0.06);

  let style: MixStyle = "phrase_kiss";
  let durationSec = 4.2;
  let reverbWashScore = 1.6;
  let bassSwapAt = 0.55;
  if (canBeatmatch && (camDist == null || camDist <= 2)) {
    style = "bass_swap";
    reverbWashScore = 1.0;
    bassSwapAt = 0.45;
  } else if (camDist != null && camDist <= 1) {
    style = "harmonic_blend";
    durationSec = 7.0;
    reverbWashScore = 2.0;
  } else if (outroEdge.rms >= 0.32) {
    style = "filter_wash";
    reverbWashScore = 2.8;
    bassSwapAt = 0.45;
  }

  const outroStartSec = roundTo(win.safeCurrentTime, 2);
  const introCueSec = roundTo(
    clampNumber(introEdge.silenceSec > 0.35 ? introEdge.silenceSec : 0, 0, win.maxIntroCue),
    2,
  );
  const rates = computeBpmMatchRates(from.bpm, to.bpm, canBeatmatch);
  const { reverbPeakWet, filterCutoffHz } = mapReverbAndFilter(style, reverbWashScore);

  return {
    fromTrackId: from.id,
    toTrackId: to.id,
    style,
    outroStartSec,
    entryDelaySec: 0,
    introCueSec,
    durationSec,
    bassSwapAt,
    bpmMatch: rates.bpmMatch,
    targetRateA: rates.targetRateA,
    startRateB: rates.startRateB,
    reverbPeakWet,
    filterCutoffHz,
    djNote: buildMixNote("DSP Live", style, durationSec, outroStartSec, introCueSec),
    source: "dsp_live_fallback",
    costUsd: 0,
    latencyMs: Math.max(0, Math.round(params.latencyMs ?? 0)),
  };
}
