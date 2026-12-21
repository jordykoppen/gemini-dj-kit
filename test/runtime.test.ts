import { afterAll, describe, expect, test } from "bun:test";
import {
  type CreateDecisionRequest,
  createGeminiDj,
  DjDecisionClient,
  DjDeadlineError,
  type RenderablePlan,
  renderTransitionPcm,
  renderTransitionPcmOffThread,
  stopRenderWorker,
  withDeadline,
} from "../src/index.js";

const pair = {
  fromAudioBase64: "AAAA",
  toAudioBase64: "BBBB",
  mimeType: "audio/ogg",
  fromMeta: "A",
  toMeta: "B",
};

describe("api_version", () => {
  test("sends v1beta by default, a custom value, or none", async () => {
    const seen: CreateDecisionRequest[] = [];
    const sdk = { decisions: { create: async (b: CreateDecisionRequest) => (seen.push(b), { answers: {} }) } };
    await new DjDecisionClient({ sdk }).judgeTransition(pair);
    await new DjDecisionClient({ sdk, apiVersion: "v2" }).judgeTransition(pair);
    await new DjDecisionClient({ sdk, apiVersion: null }).judgeTransition(pair);
    expect(seen.map((b) => b.api_version)).toEqual(["v1beta", "v2", undefined]);
    expect("api_version" in seen[2]!).toBe(false);
  });
});

describe("deadlines", () => {
  test("withDeadline passes through, times out, aborts", async () => {
    expect(await withDeadline(Promise.resolve(7), 50)).toBe(7);
    await expect(withDeadline(new Promise(() => {}), 10)).rejects.toBeInstanceOf(DjDeadlineError);
    const ctl = new AbortController();
    const p = withDeadline(new Promise(() => {}), undefined, ctl.signal);
    ctl.abort();
    await expect(p).rejects.toThrow("aborted");
    const pre = new AbortController();
    pre.abort();
    await expect(withDeadline(Promise.resolve(1), undefined, pre.signal)).rejects.toThrow("aborted");
  });

  test("a hung Decision 2 call yields the DSP plan within the deadline", async () => {
    const reasons: string[] = [];
    const dj = createGeminiDj({
      decision: { sdk: { decisions: { create: () => new Promise(() => {}) } } },
      onFallback: (_op, err) => reasons.push(String(err)),
    });
    const from = { id: "a", durationSec: 200, path: "/nope/a.mp3" };
    const to = { id: "b", durationSec: 180, path: "/nope/b.mp3" };
    const started = performance.now();
    // Clip extraction fails fast without ffmpeg/files; either way the deadline bounds it.
    const res = await dj.planLiveMix(from, to, 30, { timeoutMs: 100 });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(res.plan.source).toBe("dsp_live_fallback");
    expect(res.fallbackReason).toBeDefined();
  });

  test("default timeout comes from the DJ options; abort short-circuits", async () => {
    const dj = createGeminiDj({
      decision: { sdk: { decisions: { create: () => new Promise(() => {}) } } },
      timeoutMs: 50,
      onFallback: () => {},
    });
    const ctl = new AbortController();
    ctl.abort();
    const res = await dj.planOutroMix(
      { id: "a", durationSec: 200, path: "/x/a.mp3" },
      { id: "b", durationSec: 180, path: "/x/b.mp3" },
      { signal: ctl.signal },
    );
    expect(res.fallbackReason).toBe("aborted");
  });
});

describe("off-thread rendering", () => {
  afterAll(() => stopRenderWorker());
  const SR = 48_000;
  const plan: RenderablePlan = {
    style: "filter_wash",
    outroStartSec: 0,
    introCueSec: 0,
    durationSec: 8,
    bassSwapAt: 0.5,
    bpmMatch: false,
    targetRateA: 1,
    startRateB: 1,
    reverbPeakWet: 40,
    filterCutoffHz: 700,
  };
  const signal = (seed: number) => {
    const out = new Float32Array(8 * SR * 2);
    let x = seed;
    for (let i = 0; i < out.length; i += 1) {
      x = (x * 1103515245 + 12345) % 2147483648;
      out[i] = (x / 2147483648 - 0.5) * 0.6;
    }
    return out;
  };

  test("matches the inline render and keeps the event loop free", async () => {
    const a = signal(1);
    const b = signal(2);
    const inline = renderTransitionPcm(plan, a, b, { sampleRate: SR });

    let ticks = 0;
    const iv = setInterval(() => {
      ticks += 1;
    }, 1);
    const started = performance.now();
    const off = await renderTransitionPcmOffThread(plan, a.slice(), b.slice(), { sampleRate: SR });
    const tookMs = performance.now() - started;
    clearInterval(iv);

    expect(off.length).toBe(inline.length);
    let maxDiff = 0;
    for (let i = 0; i < off.length; i += 1) maxDiff = Math.max(maxDiff, Math.abs(off[i]! - inline[i]!));
    expect(maxDiff).toBe(0);
    // The caller's loop ran while the DSP worked elsewhere.
    expect(ticks).toBeGreaterThan(Math.min(5, tookMs / 10));
  });

  test("concurrent jobs each get their own result", async () => {
    const short = { ...plan, durationSec: 1 };
    const n = SR * 2;
    const [x, y] = await Promise.all([
      renderTransitionPcmOffThread(short, new Float32Array(n), new Float32Array(n), { sampleRate: SR }),
      renderTransitionPcmOffThread(short, new Float32Array(n).fill(0.1), new Float32Array(n).fill(0.1), {
        sampleRate: SR,
      }),
    ]);
    expect(x.every((v) => v === 0)).toBe(true);
    expect(y.some((v) => v !== 0)).toBe(true);
  });
});
