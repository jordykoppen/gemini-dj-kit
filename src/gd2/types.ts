/**
 * Wire types for the Gemini Decision 2 (`gemini-decision-2`) Decisions API, plus
 * the DJ judgment shapes the kit builds on top of it.
 *
 * Decision 2 answers calibrated questions (`noul` yes/no probability, `choice`,
 * `score` against a rubric) about mixed text/audio/image input in one request,
 * with zero output tokens. That makes it fast (sub-second) and cheap
 * ($0.10 / 1M input tokens) enough to judge every transition by ear.
 */

export type DecisionInputContent =
  | { type: "text"; text: string }
  | { type: "audio"; data: string; mime_type: string }
  | { type: "image"; data: string; mime_type: string };

export interface NoulCriteria {
  true_description?: string;
  false_description?: string;
}

export interface NoulQuestion {
  type: "noul";
  instructions: string;
  criteria?: NoulCriteria;
}

export interface ChoiceQuestion {
  type: "choice";
  instructions: string;
  criteria: Record<string, string>;
}

export interface ScoreQuestion {
  type: "score";
  instructions: string;
  /** 0-based rubric descriptions where index i corresponds to numeric level i. */
  criteria: string[];
}

export type DecisionQuestion = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export interface NoulAnswer {
  type: "noul";
  noul: number;
  confidence: number;
}

export interface ChoiceAnswer {
  type: "choice";
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface ScoreAnswer {
  type: "score";
  score: number;
  probabilities: Record<string, number>;
  confidence: number;
  legend: Record<string, string>;
}

export type DecisionAnswer = NoulAnswer | ChoiceAnswer | ScoreAnswer;

export interface ModalityTokenCount {
  modality?: string;
  tokens?: number;
}

export interface DecisionUsage {
  total_input_tokens?: number;
  total_output_tokens?: number;
  total_tokens?: number;
  input_tokens_by_modality?: ModalityTokenCount[];
}

export interface DecisionPromptFeedback {
  block_reason?: string;
  block_reason_message?: string;
}

export interface CreateDecisionRequest {
  model: string;
  input: DecisionInputContent[];
  questions: Record<string, DecisionQuestion>;
  /** Per-request API version. Decisions is a `v1beta` API. */
  api_version?: string;
}

export interface CreateDecisionResponse {
  answers?: Record<string, DecisionAnswer>;
  usage?: DecisionUsage;
  prompt_feedback?: DecisionPromptFeedback;
}

/**
 * The one method the kit needs from `@google/genai`. A real `GoogleGenAI`
 * instance satisfies it, and so does a three-line test fake.
 */
export interface DecisionsSdk {
  decisions: {
    create(body: CreateDecisionRequest): Promise<CreateDecisionResponse>;
  };
}

/* ------------------------------------------------------------------------ */
/* DJ vocabulary                                                             */
/* ------------------------------------------------------------------------ */

/** The five transition techniques the renderer can perform. */
export type MixStyle =
  | "bass_swap"
  | "filter_wash"
  | "harmonic_blend"
  | "echo_drop"
  | "phrase_kiss";

export const MIX_STYLES: readonly MixStyle[] = [
  "bass_swap",
  "filter_wash",
  "harmonic_blend",
  "echo_drop",
  "phrase_kiss",
];

/** Coarser technique vocabulary used by the plain seam judge (`judgeTransition`). */
export type TransitionStyle =
  | "beatmatch_crossfade"
  | "ambient_overlap"
  | "hard_cut"
  | "breath_pause";

export type LiveMixEntryTiming = "immediate" | "wait_1_5s" | "wait_3s";
export type LiveMixIntroCue = "cue_0s" | "cue_2s" | "cue_5s" | "cue_8s";
export type LiveMixBlendLength = "tight_2s" | "medium_4s" | "long_7s";

export type OutroMixStartBucket = "last_4s" | "last_8s" | "last_14s" | "last_20s" | "last_26s";
export type OutroMixIntroCue = "cue_0s" | "cue_2s" | "cue_5s" | "cue_8s" | "cue_12s";
export type OutroMixBlendLength = "tight_2s" | "medium_4s" | "long_7s" | "extended_10s";

/** Track description shown to Decision 2 next to the audio. */
export interface TransitionTrackMeta {
  id?: string;
  title: string;
  artist: string;
  album?: string;
  bpm?: number | null;
  camelotKey?: string | null;
  lufs?: number | null;
  outroSummary?: string;
  introSummary?: string;
}

/** Cost/latency accounting attached to every judgment. */
export interface Gd2CallStats {
  inputTokens: number;
  costUsd: number;
  latencyMs: number;
}

export interface JudgeTransitionParams {
  fromAudioBase64: string;
  toAudioBase64: string;
  mimeType: string;
  fromMeta: TransitionTrackMeta | string;
  toMeta: TransitionTrackMeta | string;
  fromDurationSec?: number;
  toDurationSec?: number;
}

export interface TransitionScores {
  seamlessProb: number;
  /** Signed energy shift in [-1, +1] where 0 = steady match, -1 = steep drop, +1 = explosive surge. */
  energyShift: number;
  /** Raw 0..4 expected score from Decision 2. */
  energyShiftScore: number;
  timbralClash: number;
  harmonicCompat: number;
  transitionStyle: TransitionStyle;
  transitionStyleProbabilities: Record<string, number>;
  confidence: number;
}

export interface TransitionJudgment extends TransitionScores, Gd2CallStats {
  rawAnswers: Record<string, DecisionAnswer>;
}

export type JudgeOutroMixParams = JudgeTransitionParams;

export interface OutroMixScores {
  seamlessProb: number;
  timbralClash: number;
  harmonicCompat: number;
  /** Signed energy shift in [-1, +1] where 0 = steady match, -1 = steep drop, +1 = explosive surge. */
  energyShift: number;
  /** Raw 0..4 expected score from Decision 2. */
  energyShiftScore: number;
  mixStyle: MixStyle;
  mixStyleProbabilities: Record<string, number>;
  outroStart: OutroMixStartBucket;
  outroStartProbabilities: Record<string, number>;
  introCue: OutroMixIntroCue;
  introCueProbabilities: Record<string, number>;
  blendLength: OutroMixBlendLength;
  blendLengthProbabilities: Record<string, number>;
  /** Probability [0, 1] that overlapping bass/sub requires an aggressive low-shelf cut/swap. */
  needsBassCutProb: number;
  /** Raw 0..4 expected score from Decision 2's reverb_wash rubric. */
  reverbWashScore: number;
  /** Normalized [0, 1] reverb wash intensity derived from reverbWashScore / 4. */
  reverbWash: number;
  /** Probability [0, 1] that rhythms/tempos align cleanly for pitch-preserved tempo ramping. */
  bpmMatchCleanProb: number;
  confidence: number;
}

export interface OutroMixJudgment extends OutroMixScores, Gd2CallStats {
  rawAnswers: Record<string, DecisionAnswer>;
}

export interface JudgeLiveMixParams {
  fromAudioBase64: string;
  toAudioBase64: string;
  mimeType: string;
  fromMeta: TransitionTrackMeta | string;
  toMeta: TransitionTrackMeta | string;
  fromDurationSec: number;
  toDurationSec: number;
  /** Playhead offset in seconds from the start of Track A's live clip. */
  playheadOffsetSec?: number;
  /** Optional absolute timestamp in Track A where the live window clip starts. */
  windowStartSec?: number;
}

export interface LiveMixScores {
  mixStyle: MixStyle;
  mixStyleProbabilities: Record<string, number>;
  entryTiming: LiveMixEntryTiming;
  entryTimingProbabilities: Record<string, number>;
  introCue: LiveMixIntroCue;
  introCueProbabilities: Record<string, number>;
  blendLength: LiveMixBlendLength;
  blendLengthProbabilities: Record<string, number>;
  /** Probability [0, 1] that overlapping bass/sub requires an aggressive low-shelf cut/swap. */
  needsBassCut: number;
  /** Raw 0..4 expected score from Decision 2's reverb_wash rubric. */
  reverbWashScore: number;
  /** Normalized [0, 1] reverb wash intensity derived from reverbWashScore / 4. */
  reverbWash: number;
  /** Probability [0, 1] that rhythms/tempos align cleanly for pitch-preserved tempo ramping. */
  bpmMatchClean: number;
  confidence: number;
}

export interface LiveMixJudgment extends LiveMixScores, Gd2CallStats {
  rawAnswers: Record<string, DecisionAnswer>;
}

export interface ListwiseTrackInput {
  id: string;
  title: string;
  artist: string;
  clipBase64: string;
  clipSeconds?: number;
  summary?: string;
}

export interface PickNextTrackListwiseParams {
  recentTracks: ListwiseTrackInput[];
  candidates: ListwiseTrackInput[];
  sessionContext?: string;
  mimeType: string;
}

export interface ListwisePick {
  chosenCandidateId: string;
  chosenProbability: number;
  rankedCandidates: Array<{ candidateId: string; probability: number }>;
  probabilities: Record<string, number>;
  /** Normalized [0, 1] flow confidence derived from Decision 2's 0..4 flow_confidence score. */
  flowConfidence: number;
  /** Raw 0..4 flow_confidence score from Decision 2. */
  flowScoreRaw: number;
  confidence: number;
}

export interface ListwisePickResult extends ListwisePick, Gd2CallStats {}
