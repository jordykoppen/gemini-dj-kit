/**
 * End-of-track auto-mix planning (A's outro -> B's intro).
 *
 * `outroPlanFromJudgment` turns Decision 2's bucketed answers into concrete
 * seconds and FX amounts; `fallbackOutroPlan` produces the same shape from
 * BPM/key/LUFS/waveform alone, so the DJ keeps mixing without a key, without
 * audio access, or when Gemini is down. Both go through `finalizeMixPlan`,
 * which is the single place safety clamps live.
 */
import type {
  MixStyle,
  OutroMixBlendLength,
  OutroMixIntroCue,
  OutroMixScores,
  OutroMixStartBucket,
  TransitionStyle,
} from "../gd2/types.ts";
import {
  camelotDistance,
  clampNumber,
  computeBpmMatchRates,
  formatMmSs,
  getEffectiveBpmDiffRatio,
  roundTo,
  sanitizeDjNote,
} from "./math.ts";
import type { DjTrack, MixPlan, SeamScores } from "./types.ts";
import { analyzeWaveformEdge, type WaveformEdgeSummary } from "./waveform.ts";

export const OUTRO_MIX_START_OFFSET_SEC: Record<OutroMixStartBucket, number> = {
  last_4s: 4,
  last_8s: 8,
  last_14s: 14,
  last_20s: 20,
  last_26s: 26,
};

export const OUTRO_MIX_INTRO_CUE_SEC: Record<OutroMixIntroCue, number> = {
  cue_0s: 0,
  cue_2s: 2,
  cue_5s: 5,
  cue_8s: 8,
  cue_12s: 12,
};

export const OUTRO_MIX_DURATION_SEC: Record<OutroMixBlendLength, number> = {
  tight_2s: 2.2,
  medium_4s: 4.5,
  long_7s: 7.0,
  extended_10s: 10.0,
};

export const MIX_STYLE_TO_TRANSITION_STYLE: Record<MixStyle, TransitionStyle> = {
  bass_swap: "beatmatch_crossfade",
  harmonic_blend: "ambient_overlap",
  filter_wash: "ambient_overlap",
  echo_drop: "breath_pause",
  phrase_kiss: "hard_cut",
};

export const MIX_STYLE_LABELS: Record<MixStyle, string> = {
  bass_swap: "Bass Swap",
  filter_wash: "Filter Wash",
  harmonic_blend: "Harmonic Blend",
  echo_drop: "Echo Drop",
  phrase_kiss: "Phrase Kiss",
};

const BASE_FILTER_HZ: Record<MixStyle, number> = {
  filter_wash: 1150,
  echo_drop: 1050,
  bass_swap: 1650,
  harmonic_blend: 1850,
  phrase_kiss: 2250,
};

/** Decision 2's 0..4 reverb_wash score -> reverb wet % and filter end point. */
export function mapReverbAndFilter(
  style: MixStyle,
  reverbWashScore: number,
): { reverbPeakWet: number; filterCutoffHz: number } {
  const normWash = clampNumber(reverbWashScore / 4, 0, 1);
  return {
    reverbPeakWet: roundTo(clampNumber(normWash * 46, 0, 46), 1),
    filterCutoffHz: Math.round(clampNumber(BASE_FILTER_HZ[style] - normWash * 650, 520, 2400)),
  };
}

export function buildMixNote(
  prefix: string,
  style: MixStyle,
  durationSec: number,
  outroStartSec: number,
  introCueSec: number,
): string {
  const cueLabel = introCueSec > 0 ? `cue ${roundTo(introCueSec, 1)}s` : "cue 0s";
  return sanitizeDjNote(
    `${prefix} · ${MIX_STYLE_LABELS[style]} · ${durationSec.toFixed(1)}s from ${formatMmSs(outroStartSec)} → ${cueLabel}`,
  );
}

/** Where the blend may start in A: within its last 28s, and not in the final 2.2s. */
export function outroWindow(durA: number, durB: number) {
  const outroMin = Math.max(0, durA - 28);
  return {
    outroMin,
    outroMax: Math.max(outroMin, durA - 2.2),
    introMax: Math.max(0, Math.min(16, durB * 0.25)),
  };
}

interface RawMixPlan {
  style: MixStyle;
  outroStartSec: number;
  introCueSec: number;
  durationSec: number;
  bassSwapAt: number;
  bpmMatch: boolean;
  reverbPeakWet: number;
  filterCutoffHz: number;
  djNote: string;
}

export function finalizeMixPlan(params: {
  from: DjTrack;
  to: DjTrack;
  raw: RawMixPlan;
  source: MixPlan["source"];
  gd2: SeamScores;
  costUsd: number;
  latencyMs: number;
}): MixPlan {
  const { from, to, raw } = params;
  const { outroMin, outroMax, introMax } = outroWindow(from.durationSec, to.durationSec);
  const rates = computeBpmMatchRates(from.bpm, to.bpm, Boolean(raw.bpmMatch));

  return {
    fromTrackId: from.id,
    toTrackId: to.id,
    style: raw.style,
    outroStartSec: roundTo(clampNumber(raw.outroStartSec, outroMin, outroMax), 2),
    introCueSec: roundTo(clampNumber(raw.introCueSec, 0, introMax), 2),
    durationSec: roundTo(clampNumber(raw.durationSec, 1.6, 12.0), 2),
    bassSwapAt: roundTo(clampNumber(raw.bassSwapAt, 0.2, 0.8), 3),
    bpmMatch: rates.bpmMatch,
    targetRateA: rates.targetRateA,
    startRateB: rates.startRateB,
    reverbPeakWet: roundTo(clampNumber(raw.reverbPeakWet, 0, 48), 1),
    filterCutoffHz: Math.round(clampNumber(raw.filterCutoffHz, 420, 3400)),
    djNote: sanitizeDjNote(raw.djNote),
    source: params.source,
    gd2: {
      seamlessProb: roundTo(clampNumber(params.gd2.seamlessProb, 0, 1), 3),
      harmonicCompat: roundTo(clampNumber(params.gd2.harmonicCompat, 0, 1), 3),
      timbralClash: roundTo(clampNumber(params.gd2.timbralClash, 0, 1), 3),
      energyShift: roundTo(clampNumber(params.gd2.energyShift, -1, 1), 3),
      transitionStyle: params.gd2.transitionStyle || "ambient_overlap",
    },
    costUsd: roundTo(Math.max(0, params.costUsd), 6),
    latencyMs: Math.max(0, Math.round(params.latencyMs)),
  };
}

/** Decision 2 outro judgment -> concrete plan. */
export function outroPlanFromJudgment(params: {
  from: DjTrack;
  to: DjTrack;
  judgment: OutroMixScores & { costUsd: number };
  latencyMs: number;
}): MixPlan {
  const { from, to, judgment } = params;
  const durA = from.durationSec;
  const { outroMin, outroMax, introMax } = outroWindow(durA, to.durationSec);

  const outroStartSec = roundTo(
    clampNumber(durA - OUTRO_MIX_START_OFFSET_SEC[judgment.outroStart], outroMin, outroMax),
    2,
  );
  const introCueSec = roundTo(
    clampNumber(OUTRO_MIX_INTRO_CUE_SEC[judgment.introCue], 0, introMax),
    2,
  );
  const durationSec = OUTRO_MIX_DURATION_SEC[judgment.blendLength];
  const { reverbPeakWet, filterCutoffHz } = mapReverbAndFilter(
    judgment.mixStyle,
    judgment.reverbWashScore,
  );

  return finalizeMixPlan({
    from,
    to,
    raw: {
      style: judgment.mixStyle,
      outroStartSec,
      introCueSec,
      durationSec,
      bassSwapAt: judgment.needsBassCutProb >= 0.6 ? 0.45 : 0.55,
      bpmMatch: judgment.bpmMatchCleanProb >= 0.55,
      reverbPeakWet,
      filterCutoffHz,
      djNote: buildMixNote("GD2 Outro", judgment.mixStyle, durationSec, outroStartSec, introCueSec),
    },
    source: "gd2_outro",
    gd2: {
      seamlessProb: judgment.seamlessProb,
      harmonicCompat: judgment.harmonicCompat,
      timbralClash: judgment.timbralClash,
      energyShift: judgment.energyShift,
      transitionStyle: MIX_STYLE_TO_TRANSITION_STYLE[judgment.mixStyle],
    },
    costUsd: judgment.costUsd,
    latencyMs: params.latencyMs,
  });
}

/** Seam scores guessed from key distance, tempo gap, loudness and edge shape. */
export function estimateFallbackSeamScores(
  from: DjTrack,
  to: DjTrack,
  outroEdge: WaveformEdgeSummary,
  introEdge: WaveformEdgeSummary,
): SeamScores {
  const camDist = camelotDistance(from.camelotKey, to.camelotKey);
  const harmonicCompat =
    camDist == null
      ? 0.62
      : camDist === 0
        ? 0.94
        : camDist === 1
          ? 0.85
          : camDist === 2
            ? 0.68
            : clampNumber(0.55 - (camDist - 2) * 0.09, 0.12, 0.55);

  const bpmRel = getEffectiveBpmDiffRatio(from.bpm, to.bpm);
  const bpmCompat =
    bpmRel == null
      ? 0.58
      : bpmRel.diffRatio <= 0.02
        ? 0.95
        : bpmRel.diffRatio <= 0.06
          ? 0.8
          : clampNumber(0.65 - (bpmRel.diffRatio - 0.06) * 2.2, 0.15, 0.65);

  const lufsDelta = (to.lufs ?? -12) - (from.lufs ?? -12);
  const timbralClash = clampNumber(
    0.18 + (1 - harmonicCompat) * 0.35 + Math.max(0, Math.abs(lufsDelta) - 2) * 0.05,
    0.05,
    0.85,
  );
  const energyShift = clampNumber((introEdge.rms - outroEdge.rms) * 1.4 + lufsDelta * 0.04, -1, 1);
  const seamlessProb = clampNumber(
    0.45 * harmonicCompat + 0.35 * bpmCompat + 0.2 * (1 - timbralClash),
    0.1,
    0.96,
  );

  let transitionStyle = "ambient_overlap";
  if (bpmRel && bpmRel.diffRatio <= 0.06 && outroEdge.rms >= 0.2 && introEdge.rms >= 0.18) {
    transitionStyle = "beatmatch_crossfade";
  } else if (timbralClash >= 0.55) {
    transitionStyle = "breath_pause";
  } else if (harmonicCompat >= 0.78 && outroEdge.rms < 0.24) {
    transitionStyle = "ambient_overlap";
  } else if (energyShift >= 0.45) {
    transitionStyle = "hard_cut";
  }

  return {
    seamlessProb: roundTo(seamlessProb, 3),
    harmonicCompat: roundTo(harmonicCompat, 3),
    timbralClash: roundTo(timbralClash, 3),
    energyShift: roundTo(energyShift, 3),
    transitionStyle,
  };
}

function buildDeterministicMixPlan(
  from: DjTrack,
  to: DjTrack,
  outroEdge: WaveformEdgeSummary,
  introEdge: WaveformEdgeSummary,
  gd2: SeamScores,
): RawMixPlan {
  const bpmRel = getEffectiveBpmDiffRatio(from.bpm, to.bpm);
  const canBeatmatch = Boolean(bpmRel && bpmRel.diffRatio <= 0.06);
  const camDist = camelotDistance(from.camelotKey, to.camelotKey);

  let style: MixStyle = "harmonic_blend";
  let durationSec = 6.5;
  let bassSwapAt = 0.5;
  let reverbPeakWet = 16;
  let filterCutoffHz = 1150;
  let bpmMatch = false;
  let djNote = "Harmonic overlap melting textures smoothly";

  if (canBeatmatch && gd2.timbralClash < 0.42 && gd2.transitionStyle === "beatmatch_crossfade") {
    style = "bass_swap";
    durationSec = gd2.harmonicCompat >= 0.78 ? 8.0 : 6.0;
    bassSwapAt = 0.52;
    reverbPeakWet = 12;
    filterCutoffHz = 950;
    bpmMatch = true;
    djNote = `Bass swap across ${Math.round(durationSec)}s — locking grooves cleanly`;
  } else if (gd2.timbralClash >= 0.52 || gd2.transitionStyle === "breath_pause") {
    style = "echo_drop";
    durationSec = 3.2;
    bassSwapAt = 0.35;
    reverbPeakWet = 38;
    filterCutoffHz = 620;
    djNote = "Reverb wash drop — clearing space for the new palette";
  } else if (camDist != null && camDist <= 1 && gd2.harmonicCompat >= 0.78) {
    style = "harmonic_blend";
    durationSec = canBeatmatch ? 9.0 : 7.5;
    bassSwapAt = 0.56;
    reverbPeakWet = 20;
    filterCutoffHz = 1400;
    bpmMatch = canBeatmatch;
    djNote =
      from.camelotKey && to.camelotKey
        ? `Key-locked blend (${from.camelotKey} → ${to.camelotKey}) drifting wide`
        : "Warm harmonic blend across overlapping tails";
  } else if (gd2.energyShift <= -0.25 || outroEdge.rms < 0.18) {
    style = "filter_wash";
    durationSec = 5.8;
    bassSwapAt = 0.44;
    reverbPeakWet = 30;
    filterCutoffHz = 760;
    bpmMatch = canBeatmatch;
    djNote = "Low-pass sweep exhaling into the next opening";
  } else if (gd2.transitionStyle === "hard_cut" || gd2.energyShift >= 0.45) {
    style = "phrase_kiss";
    durationSec = 2.8;
    bassSwapAt = 0.42;
    reverbPeakWet = 14;
    filterCutoffHz = 2200;
    bpmMatch = canBeatmatch;
    djNote = "Tight phrase kiss right on the incoming downbeat";
  } else if (canBeatmatch) {
    style = "bass_swap";
    durationSec = 7.0;
    bassSwapAt = 0.5;
    reverbPeakWet = 15;
    filterCutoffHz = 1050;
    bpmMatch = true;
    djNote = "Beatmatched crossfade trading low end at midpoint";
  }

  const introCueSec = clampNumber(
    introEdge.silenceSec > 0.35 ? introEdge.silenceSec : 0,
    0,
    Math.min(16, to.durationSec * 0.25),
  );
  const tailTrim = Math.max(outroEdge.silenceSec, 0.5);
  const outroStartSec = Math.max(0, from.durationSec - tailTrim - durationSec);

  return {
    style,
    outroStartSec,
    introCueSec,
    durationSec,
    bassSwapAt,
    bpmMatch,
    reverbPeakWet,
    filterCutoffHz,
    djNote: sanitizeDjNote(djNote),
  };
}

/** Zero-cost plan from track physics and waveform edges only. */
export function fallbackOutroPlan(params: {
  from: DjTrack;
  to: DjTrack;
  latencyMs?: number;
}): MixPlan {
  const { from, to } = params;
  const outroEdge = analyzeWaveformEdge(from.waveformPeaks, from.durationSec, "outro");
  const introEdge = analyzeWaveformEdge(to.waveformPeaks, to.durationSec, "intro");
  const gd2 = estimateFallbackSeamScores(from, to, outroEdge, introEdge);
  return finalizeMixPlan({
    from,
    to,
    raw: buildDeterministicMixPlan(from, to, outroEdge, introEdge, gd2),
    source: "dsp_fallback",
    gd2,
    costUsd: 0,
    latencyMs: params.latencyMs ?? 0,
  });
}
