import type { MixStyle } from "../gd2/types.js";

/**
 * What the planner needs to know about a track. Everything but `id` and
 * `durationSec` is optional: missing BPM/key/peaks just make the DSP fallback
 * more conservative.
 */
export interface DjTrack {
  id: string;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  durationSec: number;
  bpm?: number | null;
  /** Camelot notation, e.g. `8A`. */
  camelotKey?: string | null;
  /** Integrated loudness. */
  lufs?: number | null;
  /** Normalized 0..1 peak envelope across the whole track (any resolution). */
  waveformPeaks?: ArrayLike<number> | null;
}

/** The seam scores carried on every outro plan (GD2-judged or estimated by the fallback). */
export interface SeamScores {
  seamlessProb: number;
  harmonicCompat: number;
  timbralClash: number;
  energyShift: number;
  transitionStyle: string;
}

/**
 * A concrete, renderable transition. Plain JSON, so it can be cached or sent
 * to a native player; this kit's `renderTransition` executes it offline.
 */
export interface MixPlanCore {
  fromTrackId: string;
  toTrackId: string;
  style: MixStyle;
  /** Position in Track A (seconds) where the blend starts. */
  outroStartSec: number;
  /** Position in Track B (seconds) where it starts playing. */
  introCueSec: number;
  /** Length of the overlap. */
  durationSec: number;
  /** 0..1 point in the blend where the low end swaps from A to B. */
  bassSwapAt: number;
  bpmMatch: boolean;
  /** A ramps from 1.0 to this playback rate across the blend (pitch-preserved). */
  targetRateA: number;
  /** B starts at this rate and ramps back to 1.0. */
  startRateB: number;
  /** Peak reverb wet percentage (0..48). */
  reverbPeakWet: number;
  /** Filter sweep end point for wash/echo styles. */
  filterCutoffHz: number;
  /** One-line human description, <= 90 chars. */
  djNote: string;
  costUsd: number;
  latencyMs: number;
}

export interface MixPlan extends MixPlanCore {
  source: "gd2_outro" | "dsp_fallback";
  gd2: SeamScores;
}

export interface LiveMixPlan extends MixPlanCore {
  /** Seconds after the requested playhead before the blend starts. */
  entryDelaySec: number;
  source: "gd2_live" | "dsp_live_fallback";
}
