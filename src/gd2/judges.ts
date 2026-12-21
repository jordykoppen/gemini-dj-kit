/**
 * The DJ's ears: Decision 2 request builders and answer parsers.
 *
 * Each judge is split into `build*Request` (the exact input + calibrated
 * question set) and `parse*Answers` (answers -> typed, clamped scores). The
 * split lets a host with its own Decision 2 runner (e.g. one with a spend
 * guard) reuse the prompts without reusing the transport, while
 * `DjDecisionClient` in `client.ts` wires both halves to a bare SDK.
 *
 * The question wording is load-bearing: Decision 2 is calibrated per
 * question, so edit a criterion and every downstream threshold (bass-cut at
 * 0.6, bpm-match at 0.55, ...) may need re-tuning.
 */
import {
  AUDIO_TOKENS_PER_SECOND,
  estimateQuestionsTokens,
  estimateTextTokens,
} from "./pricing.ts";
import type {
  DecisionAnswer,
  DecisionInputContent,
  DecisionQuestion,
  JudgeLiveMixParams,
  JudgeOutroMixParams,
  JudgeTransitionParams,
  ListwisePick,
  LiveMixBlendLength,
  LiveMixEntryTiming,
  LiveMixIntroCue,
  LiveMixScores,
  MixStyle,
  OutroMixBlendLength,
  OutroMixIntroCue,
  OutroMixScores,
  OutroMixStartBucket,
  PickNextTrackListwiseParams,
  TransitionScores,
  TransitionStyle,
  TransitionTrackMeta,
} from "./types.ts";

/** A fully-built Decision 2 call, transport-agnostic. */
export interface Gd2Request {
  operation: string;
  input: DecisionInputContent[];
  questions: Record<string, DecisionQuestion>;
  audioSeconds: number;
  metadataTokens: number;
  questionTokens: number;
  estimatedInputTokens: number;
  trackId?: string;
  metadata?: Record<string, unknown>;
}

export const ENERGY_SHIFT_RUBRIC: readonly string[] = [
  "steep drop",
  "gentle cool-down",
  "steady match",
  "gentle lift",
  "explosive surge",
];

export const REVERB_WASH_RUBRIC: readonly string[] = [
  "dry and transparent — minimal or zero reverb tail needed",
  "subtle room touch — light air softens the handoff",
  "moderate studio wash — balanced tail blends edges smoothly",
  "deep atmospheric wash — generous hall reverb smooths dense energy",
  "lush cavernous wash — full hall reverb + filter sweep dissolves Track A cleanly",
];

export const FLOW_CONFIDENCE_RUBRIC: readonly string[] = [
  "poor fit — none of the candidates flow naturally",
  "weak bridge — passable but noticeable mood or texture break",
  "decent continuation — solid compatible follow-up",
  "strong flow — engaging, natural next selection",
  "seamless masterpiece — ideal sonic and emotional continuation",
];

/** Decision 2 caps a choice question's option list; more candidates than this are dropped. */
export const LISTWISE_MAX_CANDIDATES = 15;

/* ------------------------------------------------------------------------ */
/* Shared helpers                                                            */
/* ------------------------------------------------------------------------ */

export function formatTrackMeta(meta: TransitionTrackMeta | string): string {
  if (typeof meta === "string") return meta;
  const parts = [`${meta.artist} — ${meta.title}`];
  if (meta.album) parts.push(`Album: ${meta.album}`);
  const physics: string[] = [];
  if (meta.bpm != null) physics.push(`${Math.round(meta.bpm)} BPM`);
  if (meta.camelotKey) physics.push(`Key ${meta.camelotKey}`);
  if (meta.lufs != null) physics.push(`${meta.lufs.toFixed(1)} LUFS`);
  if (physics.length > 0) parts.push(`(${physics.join(", ")})`);
  if (meta.outroSummary) parts.push(`Outro: ${meta.outroSummary}`);
  if (meta.introSummary) parts.push(`Intro: ${meta.introSummary}`);
  return parts.join(" | ");
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function metaId(meta: TransitionTrackMeta | string): string | undefined {
  return typeof meta === "string" ? undefined : meta.id;
}

function finishRequest(
  base: Omit<Gd2Request, "metadataTokens" | "questionTokens" | "estimatedInputTokens">,
  labels: string[],
): Gd2Request {
  const metadataTokens = labels.reduce((sum, label) => sum + estimateTextTokens(label), 0);
  const questionTokens = estimateQuestionsTokens(base.questions);
  return {
    ...base,
    metadataTokens,
    questionTokens,
    estimatedInputTokens: Math.ceil(
      base.audioSeconds * AUDIO_TOKENS_PER_SECOND + metadataTokens + questionTokens,
    ),
  };
}

function noul(answer: DecisionAnswer | undefined, fallback = 0.5): number {
  return answer?.type === "noul" ? clamp01(answer.noul) : fallback;
}

function score04(answer: DecisionAnswer | undefined, fallback = 2): number {
  return answer?.type === "score" && Number.isFinite(answer.score)
    ? Math.max(0, Math.min(4, answer.score))
    : fallback;
}

function choice<T extends string>(
  answer: DecisionAnswer | undefined,
  allowed: readonly T[],
  fallback: T,
): { value: T; probabilities: Record<string, number> } {
  if (answer?.type !== "choice") return { value: fallback, probabilities: {} };
  const value = (allowed as readonly string[]).includes(answer.choice)
    ? (answer.choice as T)
    : fallback;
  return { value, probabilities: { ...answer.probabilities } };
}

function meanConfidence(answers: Array<DecisionAnswer | undefined>): number {
  const values: number[] = [];
  for (const a of answers) {
    if (a && typeof a.confidence === "number" && Number.isFinite(a.confidence)) {
      values.push(clamp01(a.confidence));
    }
  }
  return values.length > 0 ? values.reduce((acc, c) => acc + c, 0) / values.length : 0.5;
}

const SEAMLESS_HANDOFF: DecisionQuestion = {
  type: "noul",
  instructions:
    "Does Track B enter naturally after Track A's outro without a jarring drop, awkward silence, or abrupt sonic clash?",
  criteria: {
    true_description:
      "Smooth, musically intentional handoff where Track B feels like a natural continuation of Track A.",
    false_description:
      "Jarring, awkward, or disconnected transition where Track B breaks the momentum or mood.",
  },
};

const TIMBRAL_CLASH: DecisionQuestion = {
  type: "noul",
  instructions:
    "Do the instrumentation, sonic texture, or production color clash harshly across the seam between Track A and Track B?",
  criteria: {
    true_description:
      "Harsh timbral friction (e.g., warm dusty analog slamming into shrill brittle digital distortion).",
    false_description:
      "Compatible or complementary instrumentation and production texture across the seam.",
  },
};

const HARMONIC_COMPATIBILITY: DecisionQuestion = {
  type: "noul",
  instructions:
    "Do the musical keys, tonal centers, and harmonies blend smoothly across the transition without dissonance?",
  criteria: {
    true_description:
      "Harmonically consonant or smoothly modulated key relationship across the outro-to-intro boundary.",
    false_description:
      "Noticeable key clash or unpleasant tonal dissonance between the two tracks.",
  },
};

const ENERGY_SHIFT: DecisionQuestion = {
  type: "score",
  instructions:
    "Rate the perceived energy trajectory moving from Track A's outro into Track B's intro.",
  criteria: [...ENERGY_SHIFT_RUBRIC],
};

const NEEDS_BASS_CUT: DecisionQuestion = {
  type: "noul",
  instructions:
    "Do both tracks carry overlapping bass/sub energy requiring an aggressive low-shelf bass cut/swap?",
  criteria: {
    true_description:
      "Both Track A and Track B have prominent bass, kick, or sub-frequency energy that would muddy together without an aggressive bass cut/swap.",
    false_description:
      "At least one clip is airy, sparse, or light in low-end energy so a gentler crossfade stays clean.",
  },
};

const BPM_MATCH_CLEAN: DecisionQuestion = {
  type: "noul",
  instructions:
    "Do the rhythms/tempos align closely enough that subtle pitch-preserved tempo ramping will sound clean?",
  criteria: {
    true_description:
      "Compatible rhythmic feel and close tempo where gentle pitch-preserved tempo matching locks cleanly.",
    false_description:
      "Tempo, groove, or beatless texture differs enough that tempo ramping would sound unnatural or unnecessary.",
  },
};

const MIX_STYLE_VALUES: readonly MixStyle[] = [
  "bass_swap",
  "filter_wash",
  "harmonic_blend",
  "echo_drop",
  "phrase_kiss",
];
const TRANSITION_STYLE_VALUES: readonly TransitionStyle[] = [
  "beatmatch_crossfade",
  "ambient_overlap",
  "hard_cut",
  "breath_pause",
];
const OUTRO_START_VALUES: readonly OutroMixStartBucket[] = [
  "last_4s",
  "last_8s",
  "last_14s",
  "last_20s",
  "last_26s",
];
const OUTRO_CUE_VALUES: readonly OutroMixIntroCue[] = [
  "cue_0s",
  "cue_2s",
  "cue_5s",
  "cue_8s",
  "cue_12s",
];
const OUTRO_LEN_VALUES: readonly OutroMixBlendLength[] = [
  "tight_2s",
  "medium_4s",
  "long_7s",
  "extended_10s",
];
const LIVE_TIMING_VALUES: readonly LiveMixEntryTiming[] = ["immediate", "wait_1_5s", "wait_3s"];
const LIVE_CUE_VALUES: readonly LiveMixIntroCue[] = ["cue_0s", "cue_2s", "cue_5s", "cue_8s"];
const LIVE_LEN_VALUES: readonly LiveMixBlendLength[] = ["tight_2s", "medium_4s", "long_7s"];

/* ------------------------------------------------------------------------ */
/* judgeTransition: plain 5-question seam judge                              */
/* ------------------------------------------------------------------------ */

/**
 * Judges the musical seam between Track A's outro (last 30s) and Track B's
 * intro (first 30s): seamlessness, clash, harmony, energy shift, technique.
 */
export function buildTransitionRequest(params: JudgeTransitionParams): Gd2Request {
  const headerText = [
    "Evaluate the musical transition from Track A's outro directly into Track B's intro.",
    `Track A: ${formatTrackMeta(params.fromMeta)}`,
    `Track B: ${formatTrackMeta(params.toMeta)}`,
  ].join("\n");
  const labelA = "OUTRO OF TRACK A (last 30s):";
  const labelB = "INTRO OF TRACK B (first 30s):";

  const questions: Record<string, DecisionQuestion> = {
    seamless_handoff: SEAMLESS_HANDOFF,
    timbral_clash: TIMBRAL_CLASH,
    harmonic_compatibility: HARMONIC_COMPATIBILITY,
    energy_shift: ENERGY_SHIFT,
    transition_style: {
      type: "choice",
      instructions:
        "Select the single best DJ mixing technique for transitioning from Track A's outro into Track B's intro.",
      criteria: {
        beatmatch_crossfade:
          "Rhythmic grooves align well for a beatmatched crossfade or overlapping percussive blend.",
        ambient_overlap:
          "Atmospheric, beatless, or fading tails allow a gentle harmonic/ambient overlap.",
        hard_cut:
          "Clean decisive cut right on a downbeat or dramatic break works better than overlapping.",
        breath_pause:
          "Brief 1-2 second breath/silence between tracks preserves emotional impact and prevents clash.",
      },
    },
  };

  const fromId = metaId(params.fromMeta);
  return finishRequest(
    {
      operation: "transition_judge",
      input: [
        { type: "text", text: headerText },
        { type: "text", text: labelA },
        { type: "audio", data: params.fromAudioBase64, mime_type: params.mimeType },
        { type: "text", text: labelB },
        { type: "audio", data: params.toAudioBase64, mime_type: params.mimeType },
      ],
      questions,
      audioSeconds:
        Math.max(0, params.fromDurationSec ?? 30) + Math.max(0, params.toDurationSec ?? 30),
      trackId: fromId,
      metadata: { fromTrackId: fromId, toTrackId: metaId(params.toMeta) },
    },
    [headerText, labelA, labelB],
  );
}

export function parseTransitionAnswers(ans: Record<string, DecisionAnswer>): TransitionScores {
  const energyAns = ans.energy_shift;
  // judgeTransition historically does not clamp the raw score; keep that so callers see the true value.
  const energyShiftScore = energyAns?.type === "score" ? energyAns.score : 2;
  const style = choice(ans.transition_style, TRANSITION_STYLE_VALUES, "ambient_overlap");
  return {
    seamlessProb: noul(ans.seamless_handoff),
    energyShift: Math.max(-1, Math.min(1, (energyShiftScore - 2) / 2)),
    energyShiftScore,
    timbralClash: noul(ans.timbral_clash),
    harmonicCompat: noul(ans.harmonic_compatibility),
    transitionStyle: style.value,
    transitionStyleProbabilities: style.probabilities,
    confidence: meanConfidence([
      ans.seamless_handoff,
      ans.timbral_clash,
      ans.harmonic_compatibility,
      ans.energy_shift,
      ans.transition_style,
    ]),
  };
}

/* ------------------------------------------------------------------------ */
/* judgeOutroMix: 11-question auto-mix planner (outro -> intro)              */
/* ------------------------------------------------------------------------ */

/**
 * Single-call outro->intro auto-mix judge: Track A's last ~30s + Track B's
 * first ~30s, 11 calibrated DJ questions, zero output tokens.
 */
export function buildOutroMixRequest(params: JudgeOutroMixParams): Gd2Request {
  const fromSec = Math.max(0, params.fromDurationSec ?? 30);
  const toSec = Math.max(0, params.toDurationSec ?? 30);
  const headerText = [
    "You are an expert club DJ planning a seamless outro-to-intro auto-mix between two tracks.",
    "Listen carefully to Track A's closing outro and Track B's opening intro.",
    `Track A: ${formatTrackMeta(params.fromMeta)}`,
    `Track B: ${formatTrackMeta(params.toMeta)}`,
  ].join("\n");
  const labelA = `OUTRO OF TRACK A (last ${fromSec.toFixed(0)}s):`;
  const labelB = `INTRO OF TRACK B (first ${toSec.toFixed(0)}s):`;

  const questions: Record<string, DecisionQuestion> = {
    seamless_handoff: SEAMLESS_HANDOFF,
    timbral_clash: TIMBRAL_CLASH,
    harmonic_compatibility: HARMONIC_COMPATIBILITY,
    energy_shift: ENERGY_SHIFT,
    mix_style: {
      type: "choice",
      instructions:
        "Choose the single best DJ mixing technique for blending Track A's outro into Track B's intro.",
      criteria: {
        bass_swap:
          "Both tracks have rhythmic drive/bass where a clean EQ bass swap locks the groove.",
        filter_wash:
          "Track A carries dense/loud or atmospheric energy; a low-pass filter sweep + reverb wash dissolves cleanly into Track B.",
        harmonic_blend:
          "Keys and textures are consonant enough for a lush overlapping melodic/harmonic blend.",
        echo_drop:
          "Sharp break, clash, or dramatic energy shift where a high-pass reverb tail into a decisive Track B drop works best.",
        phrase_kiss:
          "Track A ends cleanly and Track B opens decisively for a tight, transparent studio crossfade.",
      },
    },
    outro_start: {
      type: "choice",
      instructions:
        "How many seconds before the end of Track A should the DJ start blending into Track B?",
      criteria: {
        last_4s:
          "Start very late (~4s before end) — Track A holds a strong phrase or vocal right to the finish.",
        last_8s: "Start ~8s before end — clean natural fade or final bar of Track A.",
        last_14s:
          "Start ~14s before end — Track A tapers gently or loops a rhythmic outro phrase.",
        last_20s:
          "Start ~20s before end — long quiet fade, sparse beat outro, or extended ambient tail.",
        last_26s:
          "Start ~26s before end — very long dead air, ambient drift, or repetitive outro tail.",
      },
    },
    intro_cue: {
      type: "choice",
      instructions:
        "Where in Track B's intro should playback cue in for smooth, fluent momentum?",
      criteria: {
        cue_0s: "Track B opens immediately with musical content right at 0s.",
        cue_2s: "Track B has ~2s of silence or quiet lead-in; cue in at 2s.",
        cue_5s: "Track B has a slow ~5s ambient/vinyl lead-in; cue in at 5s.",
        cue_8s:
          "Track B has an extended ~8s sparse intro; jump to the opening groove around 8s.",
        cue_12s:
          "Track B has a very long slow intro (~12s+); cue in at 12s to avoid losing energy.",
      },
    },
    blend_length: {
      type: "choice",
      instructions: "How long should the outro-to-intro overlap/crossfade last?",
      criteria: {
        tight_2s: "Crisp ~2.2s tight transition.",
        medium_4s: "Balanced ~4.5s studio crossfade.",
        long_7s: "Smooth ~7.0s DJ blend.",
        extended_10s: "Lush ~10.0s extended overlapping blend.",
      },
    },
    needs_bass_cut: NEEDS_BASS_CUT,
    reverb_wash: {
      type: "score",
      instructions:
        "How much hall reverb & filter wash helps dissolve Track A's outro smoothly into Track B?",
      criteria: [...REVERB_WASH_RUBRIC],
    },
    bpm_match_clean: BPM_MATCH_CLEAN,
  };

  const fromId = metaId(params.fromMeta);
  return finishRequest(
    {
      operation: "outro_mix_judge",
      input: [
        { type: "text", text: headerText },
        { type: "text", text: labelA },
        { type: "audio", data: params.fromAudioBase64, mime_type: params.mimeType },
        { type: "text", text: labelB },
        { type: "audio", data: params.toAudioBase64, mime_type: params.mimeType },
      ],
      questions,
      audioSeconds: fromSec + toSec,
      trackId: fromId,
      metadata: { fromTrackId: fromId, toTrackId: metaId(params.toMeta) },
    },
    [headerText, labelA, labelB],
  );
}

export function parseOutroMixAnswers(ans: Record<string, DecisionAnswer>): OutroMixScores {
  const energyShiftScore = score04(ans.energy_shift);
  const reverbWashScore = score04(ans.reverb_wash);
  const style = choice(ans.mix_style, MIX_STYLE_VALUES, "phrase_kiss");
  const outroStart = choice(ans.outro_start, OUTRO_START_VALUES, "last_8s");
  const introCue = choice(ans.intro_cue, OUTRO_CUE_VALUES, "cue_0s");
  const blendLength = choice(ans.blend_length, OUTRO_LEN_VALUES, "medium_4s");
  return {
    seamlessProb: noul(ans.seamless_handoff),
    timbralClash: noul(ans.timbral_clash),
    harmonicCompat: noul(ans.harmonic_compatibility),
    energyShift: Math.max(-1, Math.min(1, (energyShiftScore - 2) / 2)),
    energyShiftScore,
    mixStyle: style.value,
    mixStyleProbabilities: style.probabilities,
    outroStart: outroStart.value,
    outroStartProbabilities: outroStart.probabilities,
    introCue: introCue.value,
    introCueProbabilities: introCue.probabilities,
    blendLength: blendLength.value,
    blendLengthProbabilities: blendLength.probabilities,
    needsBassCutProb: noul(ans.needs_bass_cut),
    reverbWashScore,
    reverbWash: clamp01(reverbWashScore / 4),
    bpmMatchCleanProb: noul(ans.bpm_match_clean),
    confidence: meanConfidence([
      ans.seamless_handoff,
      ans.timbral_clash,
      ans.harmonic_compatibility,
      ans.energy_shift,
      ans.mix_style,
      ans.outro_start,
      ans.intro_cue,
      ans.blend_length,
      ans.needs_bass_cut,
      ans.reverb_wash,
      ans.bpm_match_clean,
    ]),
  };
}

/* ------------------------------------------------------------------------ */
/* judgeLiveMix: 7-question mid-song (skip) mix                              */
/* ------------------------------------------------------------------------ */

/**
 * Ultra-low-latency live judge: a short window around Track A's playhead plus
 * Track B's intro. Used when the listener skips mid-song and the DJ must mix
 * out *now* rather than at the outro.
 */
export function buildLiveMixRequest(params: JudgeLiveMixParams): Gd2Request {
  const fromSec = Math.max(0, params.fromDurationSec);
  const toSec = Math.max(0, params.toDurationSec);
  const playheadOffset = Math.max(0, Math.min(fromSec, params.playheadOffsetSec ?? 0));
  const windowStartLabel =
    typeof params.windowStartSec === "number" && Number.isFinite(params.windowStartSec)
      ? ` starting at ${Math.max(0, params.windowStartSec).toFixed(1)}s`
      : "";

  const headerText = [
    "You are an expert live club DJ performing an immediate on-the-fly transition right now.",
    "Listen to Track A's live window around the active playhead and Track B's opening intro.",
    `Track A: ${formatTrackMeta(params.fromMeta)}`,
    `Track B: ${formatTrackMeta(params.toMeta)}`,
  ].join("\n");
  const labelA = `TRACK A LIVE WINDOW (${fromSec.toFixed(1)}s${windowStartLabel}) — PLAYHEAD IS AT +${playheadOffset.toFixed(1)}s INTO THIS CLIP:`;
  const labelB = `INTRO OF TRACK B (first ${toSec.toFixed(1)}s):`;

  const questions: Record<string, DecisionQuestion> = {
    mix_style: {
      type: "choice",
      instructions:
        "Choose the single best live DJ transition style right at Track A's active playhead into Track B's intro.",
      criteria: {
        bass_swap:
          "Both clips have rhythmic drive/bass where a clean EQ bass swap locks the groove.",
        filter_wash:
          "Track A is currently dense/loud or atmospheric; sweeping a low-pass filter + reverb wash dissolves cleanly into Track B.",
        harmonic_blend:
          "Keys and instrumentation are consonant enough for a smooth overlapping melodic blend.",
        echo_drop:
          "Track A has high energy/vocals or a sharp break where a high-pass reverb tail into a decisive Track B drop works best.",
        phrase_kiss:
          "Track A is sparse/quiet right now and Track B opens cleanly for a tight, transparent studio crossfade.",
      },
    },
    entry_timing: {
      type: "choice",
      instructions:
        "Relative to the active playhead marker in Track A's clip, when should the DJ start blending?",
      criteria: {
        immediate:
          "Safe to start blending right now (within 0.2s) without chopping mid-word or clashing.",
        wait_1_5s:
          "Wait ~1.5 seconds for the current bar or vocal word to finish cleanly before blending.",
        wait_3s:
          "Wait ~3 seconds for the active vocal phrase or musical hook to resolve before dissolving.",
      },
    },
    intro_cue: {
      type: "choice",
      instructions:
        "Where in Track B's intro should playback cue in for immediate, fluent momentum?",
      criteria: {
        cue_0s: "Track B opens immediately with musical content right at 0s.",
        cue_2s: "Track B has ~2s of silence or quiet lead-in; cue in at 2s.",
        cue_5s: "Track B has a slow ~5s ambient/vinyl lead-in; cue in at 5s for fluent flow.",
        cue_8s: "Track B has a long sparse intro; jump straight to the groove around 8s.",
      },
    },
    blend_length: {
      type: "choice",
      instructions: "How long should the live overlap/crossfade last?",
      criteria: {
        tight_2s: "Crisp ~2.2s transition.",
        medium_4s: "Smooth ~4.2s transition.",
        long_7s: "Lush ~7.0s extended DJ blend.",
      },
    },
    needs_bass_cut: NEEDS_BASS_CUT,
    reverb_wash: {
      type: "score",
      instructions:
        "How much hall reverb & filter wash helps dissolve Track A smoothly at this live timestamp?",
      criteria: [...REVERB_WASH_RUBRIC],
    },
    bpm_match_clean: BPM_MATCH_CLEAN,
  };

  const fromId = metaId(params.fromMeta);
  return finishRequest(
    {
      operation: "live_mix_judge",
      input: [
        { type: "text", text: headerText },
        { type: "text", text: labelA },
        { type: "audio", data: params.fromAudioBase64, mime_type: params.mimeType },
        { type: "text", text: labelB },
        { type: "audio", data: params.toAudioBase64, mime_type: params.mimeType },
      ],
      questions,
      audioSeconds: fromSec + toSec,
      trackId: fromId,
      metadata: {
        fromTrackId: fromId,
        toTrackId: metaId(params.toMeta),
        playheadOffsetSec: playheadOffset,
        windowStartSec: params.windowStartSec,
      },
    },
    [headerText, labelA, labelB],
  );
}

export function parseLiveMixAnswers(ans: Record<string, DecisionAnswer>): LiveMixScores {
  const reverbWashScore = score04(ans.reverb_wash);
  const style = choice(ans.mix_style, MIX_STYLE_VALUES, "phrase_kiss");
  const timing = choice(ans.entry_timing, LIVE_TIMING_VALUES, "immediate");
  const cue = choice(ans.intro_cue, LIVE_CUE_VALUES, "cue_0s");
  const len = choice(ans.blend_length, LIVE_LEN_VALUES, "medium_4s");
  return {
    mixStyle: style.value,
    mixStyleProbabilities: style.probabilities,
    entryTiming: timing.value,
    entryTimingProbabilities: timing.probabilities,
    introCue: cue.value,
    introCueProbabilities: cue.probabilities,
    blendLength: len.value,
    blendLengthProbabilities: len.probabilities,
    needsBassCut: noul(ans.needs_bass_cut),
    reverbWashScore,
    reverbWash: clamp01(reverbWashScore / 4),
    bpmMatchClean: noul(ans.bpm_match_clean),
    confidence: meanConfidence([
      ans.mix_style,
      ans.entry_timing,
      ans.intro_cue,
      ans.blend_length,
      ans.needs_bass_cut,
      ans.reverb_wash,
      ans.bpm_match_clean,
    ]),
  };
}

/* ------------------------------------------------------------------------ */
/* pickNextTrackListwise: choose the next track by ear                       */
/* ------------------------------------------------------------------------ */

export interface ListwiseRequest extends Gd2Request {
  /** `cand_N` option id -> caller's candidate id. */
  optionIdToCandidateId: Map<string, string>;
  /** Candidates actually sent (capped at LISTWISE_MAX_CANDIDATES). */
  candidateIds: string[];
}

/**
 * Builds the listwise "which of these is the best next track" request. Needs
 * at least two candidates (Decision 2 choice questions need >= 2 options);
 * use `trivialListwisePick` for one.
 */
export function buildListwiseRequest(params: PickNextTrackListwiseParams): ListwiseRequest {
  const capped = params.candidates.slice(0, LISTWISE_MAX_CANDIDATES);
  if (capped.length < 2) {
    throw new Error("buildListwiseRequest needs at least 2 candidates");
  }

  const headerLines = [
    "You are a master live DJ selecting the single best next track by ear.",
    "Listen carefully to the recent listening arc, then compare every candidate track clip.",
  ];
  if (params.sessionContext) {
    headerLines.push(`Session context & steering: ${params.sessionContext}`);
  }
  const header = headerLines.join("\n");

  const input: DecisionInputContent[] = [{ type: "text", text: header }];
  const labels = [header];
  let audioSeconds = 0;

  params.recentTracks.forEach((track, i) => {
    const label = `RECENT TRACK ${i + 1}: ${track.artist} — ${track.title}${
      track.summary ? ` (${track.summary})` : ""
    }`;
    input.push({ type: "text", text: label });
    input.push({ type: "audio", data: track.clipBase64, mime_type: params.mimeType });
    audioSeconds += track.clipSeconds ?? 25;
    labels.push(label);
  });

  const optionIdToCandidateId = new Map<string, string>();
  const criteria: Record<string, string> = {};
  capped.forEach((cand, i) => {
    const optionId = `cand_${i}`;
    optionIdToCandidateId.set(optionId, cand.id);
    const desc = `${cand.artist} — ${cand.title}${cand.summary ? ` (${cand.summary})` : ""}`;
    const label = `CANDIDATE [${optionId}]: ${desc}`;
    criteria[optionId] = desc;
    input.push({ type: "text", text: label });
    input.push({ type: "audio", data: cand.clipBase64, mime_type: params.mimeType });
    audioSeconds += cand.clipSeconds ?? 25;
    labels.push(label);
  });

  const questions: Record<string, DecisionQuestion> = {
    next_track: {
      type: "choice",
      instructions:
        "Which candidate track is the single most compelling, cohesive next track to play right after the recent listening arc? Judge strictly by ear: sonic flow, emotional arc, groove continuity, and surprise without whiplash.",
      criteria,
    },
    flow_confidence: {
      type: "score",
      instructions:
        "How strong is the best available transition among these candidates relative to the recent listening arc?",
      criteria: [...FLOW_CONFIDENCE_RUBRIC],
    },
  };

  return {
    ...finishRequest(
      {
        operation: "live_dj_listwise",
        input,
        questions,
        audioSeconds,
        metadata: {
          recentCount: params.recentTracks.length,
          candidateCount: capped.length,
        },
      },
      labels,
    ),
    optionIdToCandidateId,
    candidateIds: capped.map((c) => c.id),
  };
}

export function trivialListwisePick(candidateId: string): ListwisePick {
  return {
    chosenCandidateId: candidateId,
    chosenProbability: 1,
    rankedCandidates: [{ candidateId, probability: 1 }],
    probabilities: { [candidateId]: 1 },
    flowConfidence: 1,
    flowScoreRaw: 4,
    confidence: 1,
  };
}

export function parseListwiseAnswers(
  ans: Record<string, DecisionAnswer>,
  request: Pick<ListwiseRequest, "optionIdToCandidateId" | "candidateIds">,
): ListwisePick {
  const nextAns = ans.next_track;
  const flowAns = ans.flow_confidence;

  const probabilities: Record<string, number> = {};
  for (const [optionId, candidateId] of request.optionIdToCandidateId.entries()) {
    const raw = nextAns?.type === "choice" ? nextAns.probabilities[optionId] : undefined;
    probabilities[candidateId] = clamp01(raw ?? 0);
  }
  const rankedCandidates = Object.entries(probabilities)
    .map(([candidateId, probability]) => ({ candidateId, probability }))
    .sort((a, b) => b.probability - a.probability);

  const mapped =
    nextAns?.type === "choice" ? request.optionIdToCandidateId.get(nextAns.choice) : undefined;
  const chosenCandidateId =
    mapped ?? rankedCandidates[0]?.candidateId ?? request.candidateIds[0] ?? "";
  const chosenProbability = probabilities[chosenCandidateId] ?? 0;
  const flowScoreRaw = flowAns?.type === "score" ? flowAns.score : 2;

  return {
    chosenCandidateId,
    chosenProbability,
    rankedCandidates,
    probabilities,
    flowConfidence: clamp01(flowScoreRaw / 4),
    flowScoreRaw,
    confidence: nextAns?.type === "choice" ? clamp01(nextAns.confidence) : chosenProbability,
  };
}
