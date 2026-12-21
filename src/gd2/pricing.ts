import type { DecisionQuestion } from "./types.ts";

/**
 * Decision 2 bills every input modality at $0.10 / 1M tokens and output at $0.
 * Audio is tokenized at 32 tokens per second, so a 30s+30s seam judgment is
 * ~2k audio tokens: about $0.0002 a transition.
 */
export const DECISION_MODEL = "gemini-decision-2";
export const DECISION_INPUT_USD_PER_MILLION = 0.1;
export const AUDIO_TOKENS_PER_SECOND = 32;

/** ~4 characters per token. */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateQuestionsTokens(questions: Record<string, DecisionQuestion>): number {
  let tokens = 0;
  for (const [key, q] of Object.entries(questions)) {
    tokens += estimateTextTokens(key) + estimateTextTokens(q.instructions) + 8;
    if (q.type === "noul" && q.criteria) {
      tokens += estimateTextTokens(q.criteria.true_description ?? "");
      tokens += estimateTextTokens(q.criteria.false_description ?? "");
    } else if (q.type === "choice") {
      for (const [optKey, desc] of Object.entries(q.criteria)) {
        tokens += estimateTextTokens(optKey) + estimateTextTokens(desc) + 3;
      }
    } else if (q.type === "score") {
      for (const level of q.criteria) {
        tokens += estimateTextTokens(level) + 2;
      }
    }
  }
  return tokens;
}

export function decisionCostUsd(
  inputTokens: number,
  usdPerMillion = DECISION_INPUT_USD_PER_MILLION,
): number {
  return Math.max(0, inputTokens) * usdPerMillion / 1_000_000;
}
