/**
 * A small, dependency-free Decision 2 runner for hosts that don't already
 * have one. Hosts with their own (spend-guarded) runner can skip this and use
 * the request builders/parsers from `judges.ts` directly.
 */
import {
  buildListwiseRequest,
  buildLiveMixRequest,
  buildOutroMixRequest,
  buildTransitionRequest,
  type Gd2Request,
  LISTWISE_MAX_CANDIDATES,
  parseListwiseAnswers,
  parseLiveMixAnswers,
  parseOutroMixAnswers,
  parseTransitionAnswers,
  trivialListwisePick,
} from "./judges.js";
import { DECISION_MODEL, decisionCostUsd } from "./pricing.js";
import type {
  DecisionAnswer,
  DecisionQuestion,
  DecisionsSdk,
  DecisionUsage,
  JudgeLiveMixParams,
  JudgeOutroMixParams,
  JudgeTransitionParams,
  ListwisePickResult,
  LiveMixJudgment,
  OutroMixJudgment,
  PickNextTrackListwiseParams,
  TransitionJudgment,
} from "./types.js";

export class DecisionBlockedError extends Error {
  readonly blockReason: string;
  readonly retryable = false;

  constructor(blockReason: string, detail?: string) {
    super(`Decision 2 input blocked (${blockReason})${detail ? `: ${detail}` : ""}`);
    this.name = "DecisionBlockedError";
    this.blockReason = blockReason;
  }
}

/** What a finished call cost; hand it to your own tracing/spend accounting. */
export interface Gd2UsageEvent {
  model: string;
  operation: string;
  inputTokens: number;
  costUsd: number;
  latencyMs: number;
  audioSeconds: number;
  trackId?: string;
  metadata?: Record<string, unknown>;
  rawUsage?: DecisionUsage;
}

export interface Gd2RetryOptions {
  /** Retries after the first attempt (default 2). 0 disables retrying. */
  maxRetries?: number;
  /** First backoff in ms, doubled each retry (default 400). */
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface DjDecisionClientOptions {
  /** A `GoogleGenAI` instance (or anything with `decisions.create`). */
  sdk: DecisionsSdk;
  /** Defaults to `gemini-decision-2`. */
  model?: string;
  /**
   * Sent as `api_version` on every request (default `v1beta`, where the
   * Decisions API lives), so a `GoogleGenAI` built without
   * `apiVersion: "v1beta"` still works. Pass `null` to send none.
   */
  apiVersion?: string | null;
  /** USD per 1M input tokens, for cost reporting (default $0.10). */
  usdPerMillionInput?: number;
  retry?: Gd2RetryOptions;
  /**
   * Called with the *estimated* cost before each request. Throw to veto the
   * call (e.g. a daily budget). The DJ helpers treat a throw like any other
   * failure and fall back to the DSP plan.
   */
  beforeCall?: (estimate: { operation: string; estimatedCostUsd: number }) => void | Promise<void>;
  /** Called after each successful request with actual tokens/cost/latency. */
  onUsage?: (event: Gd2UsageEvent) => void;
}

export interface Gd2RunResult {
  answers: Record<string, DecisionAnswer>;
  inputTokens: number;
  costUsd: number;
  latencyMs: number;
  rawUsage?: DecisionUsage;
}

const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EPIPE",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export function isRetryableGeminiError(error: unknown): boolean {
  if (error instanceof DecisionBlockedError) return false;
  if (!error || typeof error !== "object") return false;
  const e = error as Record<string, unknown>;
  for (const field of ["status", "statusCode", "code"]) {
    const v = e[field];
    if (typeof v === "number" && RETRYABLE_STATUS.has(v)) return true;
    if (typeof v === "string" && RETRYABLE_CODES.has(v)) return true;
  }
  const cause = e.cause;
  if (cause && typeof cause === "object" && cause !== error) {
    return isRetryableGeminiError(cause);
  }
  return false;
}

/**
 * Decisions API question ids must match `[A-Za-z0-9_-]{1,64}`. Encode
 * anything else (e.g. `sonic.warmth`) on the wire and map answers back.
 */
export function encodeQuestionKeys(questions: Record<string, DecisionQuestion>): {
  wire: Record<string, DecisionQuestion>;
  wireToOrig: Map<string, string>;
} {
  const wire: Record<string, DecisionQuestion> = {};
  const wireToOrig = new Map<string, string>();
  let seq = 0;
  for (const [orig, q] of Object.entries(questions)) {
    let key = /^[A-Za-z0-9_-]{1,64}$/.test(orig)
      ? orig
      : orig.replace(/[^A-Za-z0-9_-]+/g, "__").replace(/^_+|_+$/g, "").slice(0, 64);
    if (!key) key = `q_${seq++}`;
    while (wireToOrig.has(key)) {
      const suffix = `_${seq++}`;
      key = `${key.slice(0, 64 - suffix.length)}${suffix}`;
    }
    wireToOrig.set(key, orig);
    wire[key] = q;
  }
  return { wire, wireToOrig };
}

export class DjDecisionClient {
  readonly model: string;
  private readonly apiVersion: string | null;
  private readonly sdk: DecisionsSdk;
  private readonly usdPerMillion: number | undefined;
  private readonly retry: Required<Gd2RetryOptions>;
  private readonly beforeCall: DjDecisionClientOptions["beforeCall"];
  private readonly onUsage: DjDecisionClientOptions["onUsage"];

  constructor(options: DjDecisionClientOptions) {
    this.sdk = options.sdk;
    this.model = options.model ?? DECISION_MODEL;
    this.apiVersion = options.apiVersion === undefined ? "v1beta" : options.apiVersion;
    this.usdPerMillion = options.usdPerMillionInput;
    this.retry = {
      maxRetries: Math.max(0, options.retry?.maxRetries ?? 2),
      baseDelayMs: Math.max(0, options.retry?.baseDelayMs ?? 400),
      sleep: options.retry?.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
    };
    this.beforeCall = options.beforeCall;
    this.onUsage = options.onUsage;
  }

  /** Runs any built request (including your own question sets). */
  async run(request: Gd2Request): Promise<Gd2RunResult> {
    const estimatedCostUsd = decisionCostUsd(request.estimatedInputTokens, this.usdPerMillion);
    await this.beforeCall?.({ operation: request.operation, estimatedCostUsd });

    const { wire, wireToOrig } = encodeQuestionKeys(request.questions);
    const startedAt = performance.now();

    let attempt = 0;
    let response;
    for (;;) {
      try {
        response = await this.sdk.decisions.create({
          model: this.model,
          input: request.input,
          questions: wire,
          ...(this.apiVersion ? { api_version: this.apiVersion } : {}),
        });
        break;
      } catch (err) {
        if (attempt >= this.retry.maxRetries || !isRetryableGeminiError(err)) throw err;
        await this.retry.sleep(this.retry.baseDelayMs * 2 ** attempt);
        attempt += 1;
      }
    }
    const latencyMs = Math.max(0, Math.round(performance.now() - startedAt));

    const answersRaw = response.answers ?? {};
    if (response.prompt_feedback?.block_reason && Object.keys(answersRaw).length === 0) {
      throw new DecisionBlockedError(
        response.prompt_feedback.block_reason,
        response.prompt_feedback.block_reason_message,
      );
    }

    const answers: Record<string, DecisionAnswer> = {};
    for (const [wireKey, a] of Object.entries(answersRaw)) {
      answers[wireToOrig.get(wireKey) ?? wireKey] = a;
    }

    const reported = response.usage?.total_input_tokens;
    const inputTokens =
      typeof reported === "number" && reported > 0 ? reported : request.estimatedInputTokens;
    const costUsd = decisionCostUsd(inputTokens, this.usdPerMillion);

    this.onUsage?.({
      model: this.model,
      operation: request.operation,
      inputTokens,
      costUsd,
      latencyMs,
      audioSeconds: request.audioSeconds,
      trackId: request.trackId,
      metadata: request.metadata,
      rawUsage: response.usage,
    });

    return { answers, inputTokens, costUsd, latencyMs, rawUsage: response.usage };
  }

  async judgeTransition(params: JudgeTransitionParams): Promise<TransitionJudgment> {
    const r = await this.run(buildTransitionRequest(params));
    return { ...parseTransitionAnswers(r.answers), ...stats(r), rawAnswers: r.answers };
  }

  async judgeOutroMix(params: JudgeOutroMixParams): Promise<OutroMixJudgment> {
    const r = await this.run(buildOutroMixRequest(params));
    return { ...parseOutroMixAnswers(r.answers), ...stats(r), rawAnswers: r.answers };
  }

  async judgeLiveMix(params: JudgeLiveMixParams): Promise<LiveMixJudgment> {
    const r = await this.run(buildLiveMixRequest(params));
    return { ...parseLiveMixAnswers(r.answers), ...stats(r), rawAnswers: r.answers };
  }

  async pickNextTrackListwise(params: PickNextTrackListwiseParams): Promise<ListwisePickResult> {
    const capped = params.candidates.slice(0, LISTWISE_MAX_CANDIDATES);
    const sole = capped[0];
    if (!sole) throw new Error("pickNextTrackListwise requires at least one candidate track");
    if (capped.length === 1) {
      return { ...trivialListwisePick(sole.id), inputTokens: 0, costUsd: 0, latencyMs: 0 };
    }
    const request = buildListwiseRequest(params);
    const r = await this.run(request);
    return { ...parseListwiseAnswers(r.answers, request), ...stats(r) };
  }
}

function stats(r: Gd2RunResult) {
  return { inputTokens: r.inputTokens, costUsd: r.costUsd, latencyMs: r.latencyMs };
}
