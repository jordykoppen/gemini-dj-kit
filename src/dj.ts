/**
 * The batteries-included DJ: give it two tracks with local file paths and it
 * extracts the clips, asks Decision 2, and turns the answers into a plan. Any
 * failure (no key, budget veto, blocked input, ffmpeg error, missing file)
 * degrades to the zero-cost DSP plan, so callers always get something to play.
 */
import { extractSeamClip, extractWindowClip } from "./audio/clips.ts";
import { DjDecisionClient, type DjDecisionClientOptions } from "./gd2/client.ts";
import type {
  ListwisePickResult,
  LiveMixJudgment,
  OutroMixJudgment,
  TransitionTrackMeta,
} from "./gd2/types.ts";
import { liveMixWindow, fallbackLivePlan, livePlanFromJudgment } from "./plan/live.ts";
import { fallbackOutroPlan, outroPlanFromJudgment } from "./plan/outro.ts";
import type { DjTrack, LiveMixPlan, MixPlan } from "./plan/types.ts";

export interface DjTrackSource extends DjTrack {
  /** Local file ffmpeg can read. Without it the DJ plans from metadata only. */
  path?: string | null;
  /** Stable key for the on-disk clip cache (e.g. a content hash). */
  cacheKey?: string | null;
}

export interface GeminiDjOptions {
  /**
   * Decision 2 access: a ready `DjDecisionClient`, or options to build one.
   * Omit to run DSP-only (free, deterministic, no network).
   */
  decision?: DjDecisionClient | DjDecisionClientOptions;
  /** Directory for cached seam clips (`<dir>/clips/*.ogg`). */
  cacheDir?: string;
  /** Seconds of outro/intro Decision 2 hears for end-of-track mixes (default 30). */
  seamSeconds?: number;
  /** Called whenever a GD2 path falls back to DSP. Defaults to console.warn. */
  onFallback?: (operation: string, error: unknown) => void;
}

export interface PlanResult<P, J> {
  plan: P;
  /** Present when Decision 2 planned the mix. */
  judgment?: J;
  /** Present when the DSP fallback was used; why. */
  fallbackReason?: string;
}

export interface PickNextResult {
  track: DjTrackSource;
  pick?: ListwisePickResult;
  fallbackReason?: string;
}

function toMeta(t: DjTrackSource): TransitionTrackMeta {
  return {
    id: t.id,
    title: t.title ?? "Untitled",
    artist: t.artist ?? "Unknown Artist",
    album: t.album ?? undefined,
    bpm: t.bpm ?? null,
    camelotKey: t.camelotKey ?? null,
    lufs: t.lufs ?? null,
  };
}

function reason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class GeminiDj {
  readonly decision: DjDecisionClient | null;
  private readonly cacheDir?: string;
  private readonly seamSeconds: number;
  private readonly onFallback: (operation: string, error: unknown) => void;

  constructor(options: GeminiDjOptions = {}) {
    const d = options.decision;
    this.decision = !d ? null : d instanceof DjDecisionClient ? d : new DjDecisionClient(d);
    this.cacheDir = options.cacheDir;
    this.seamSeconds = options.seamSeconds ?? 30;
    this.onFallback =
      options.onFallback ??
      ((op, err) => console.warn(`[gemini-dj-kit] ${op}: falling back to DSP plan:`, reason(err)));
  }

  /** Plans the end-of-track mix from A's outro into B's intro. */
  async planOutroMix(
    from: DjTrackSource,
    to: DjTrackSource,
  ): Promise<PlanResult<MixPlan, OutroMixJudgment>> {
    const startedAt = performance.now();
    const elapsed = () => performance.now() - startedAt;

    if (this.decision && from.path && to.path) {
      try {
        const [outro, intro] = await Promise.all([
          extractSeamClip({
            path: from.path,
            edge: "outro",
            durationSec: from.durationSec,
            seconds: this.seamSeconds,
            cache: this.cacheDir && from.cacheKey ? { dir: this.cacheDir, key: from.cacheKey } : undefined,
          }),
          extractSeamClip({
            path: to.path,
            edge: "intro",
            durationSec: to.durationSec,
            seconds: this.seamSeconds,
            cache: this.cacheDir && to.cacheKey ? { dir: this.cacheDir, key: to.cacheKey } : undefined,
          }),
        ]);
        const judgment = await this.decision.judgeOutroMix({
          fromAudioBase64: outro.base64,
          toAudioBase64: intro.base64,
          mimeType: outro.mimeType,
          fromMeta: toMeta(from),
          toMeta: toMeta(to),
          fromDurationSec: outro.durationSec,
          toDurationSec: intro.durationSec,
        });
        return {
          plan: outroPlanFromJudgment({ from, to, judgment, latencyMs: elapsed() }),
          judgment,
        };
      } catch (err) {
        this.onFallback("planOutroMix", err);
        return { plan: fallbackOutroPlan({ from, to, latencyMs: elapsed() }), fallbackReason: reason(err) };
      }
    }
    return {
      plan: fallbackOutroPlan({ from, to, latencyMs: elapsed() }),
      fallbackReason: this.decision ? "missing audio path" : "no Decision 2 client",
    };
  }

  /** Plans an immediate mix out of A at `currentTimeSec` (listener skipped). */
  async planLiveMix(
    from: DjTrackSource,
    to: DjTrackSource,
    currentTimeSec: number,
  ): Promise<PlanResult<LiveMixPlan, LiveMixJudgment>> {
    const startedAt = performance.now();
    const elapsed = () => performance.now() - startedAt;

    if (this.decision && from.path && to.path) {
      try {
        const win = liveMixWindow(from, to, currentTimeSec);
        const [clipA, clipB] = await Promise.all([
          extractWindowClip(from.path, win.windowStart, win.windowDur),
          extractWindowClip(to.path, 0, win.introDur),
        ]);
        const judgment = await this.decision.judgeLiveMix({
          fromAudioBase64: clipA.base64,
          toAudioBase64: clipB.base64,
          mimeType: clipA.mimeType,
          fromMeta: toMeta(from),
          toMeta: toMeta(to),
          fromDurationSec: clipA.durationSec,
          toDurationSec: clipB.durationSec,
          playheadOffsetSec: win.playheadOffset,
          windowStartSec: win.windowStart,
        });
        return {
          plan: livePlanFromJudgment({ from, to, currentTimeSec, judgment, latencyMs: elapsed() }),
          judgment,
        };
      } catch (err) {
        this.onFallback("planLiveMix", err);
        return {
          plan: fallbackLivePlan({ from, to, currentTimeSec, latencyMs: elapsed() }),
          fallbackReason: reason(err),
        };
      }
    }
    return {
      plan: fallbackLivePlan({ from, to, currentTimeSec, latencyMs: elapsed() }),
      fallbackReason: this.decision ? "missing audio path" : "no Decision 2 client",
    };
  }

  /**
   * Picks the next track by ear: Decision 2 hears a clip of each recent track
   * and each candidate (taken around 40% in, where the song has settled) and
   * chooses. Without Decision 2 or audio, returns the first candidate.
   */
  async pickNext(params: {
    recent: DjTrackSource[];
    candidates: DjTrackSource[];
    sessionContext?: string;
    clipSeconds?: number;
  }): Promise<PickNextResult> {
    const first = params.candidates[0];
    if (!first) throw new Error("pickNext needs at least one candidate");
    if (!this.decision || params.candidates.length === 1) {
      return { track: first, fallbackReason: this.decision ? "single candidate" : "no Decision 2 client" };
    }

    const clipSeconds = params.clipSeconds ?? 20;
    const withPaths = (ts: DjTrackSource[]) => ts.filter((t) => t.path);
    const clip = async (t: DjTrackSource) => {
      const start = Math.max(0, t.durationSec * 0.4 - clipSeconds / 2);
      const c = await extractWindowClip(t.path!, start, Math.min(clipSeconds, t.durationSec || clipSeconds));
      return {
        id: t.id,
        title: t.title ?? "Untitled",
        artist: t.artist ?? "Unknown Artist",
        clipBase64: c.base64,
        clipSeconds: c.durationSec,
      };
    };

    try {
      const candidates = withPaths(params.candidates);
      if (candidates.length === 0) throw new Error("no candidate has an audio path");
      const [recent, cands] = await Promise.all([
        Promise.all(withPaths(params.recent).slice(-3).map(clip)),
        Promise.all(candidates.map(clip)),
      ]);
      const pick = await this.decision.pickNextTrackListwise({
        recentTracks: recent,
        candidates: cands,
        sessionContext: params.sessionContext,
        mimeType: "audio/ogg",
      });
      const track = params.candidates.find((t) => t.id === pick.chosenCandidateId) ?? first;
      return { track, pick };
    } catch (err) {
      this.onFallback("pickNext", err);
      return { track: first, fallbackReason: reason(err) };
    }
  }
}

export function createGeminiDj(options: GeminiDjOptions = {}): GeminiDj {
  return new GeminiDj(options);
}
