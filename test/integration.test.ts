/**
 * Real ffmpeg round trips. Skipped when ffmpeg isn't installed
 * (`nix shell nixpkgs#ffmpeg-headless -c bun test` to run them).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CreateDecisionRequest,
  createGeminiDj,
  encodePcm,
  extractSeamClip,
  extractWindowClip,
  hasFfmpeg,
  renderTransition,
  resolveFfmpegBin,
} from "../src/index.js";

const enabled = hasFfmpeg();
let dir = "";
let trackA = "";
let trackB = "";

async function sine(path: string, freq: number, seconds: number) {
  const proc = Bun.spawn(
    [
      resolveFfmpegBin(),
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `sine=frequency=${freq}:duration=${seconds}`,
      "-ac",
      "2",
      "-c:a",
      "libmp3lame",
      path,
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if ((await proc.exited) !== 0) throw new Error(await new Response(proc.stderr).text());
}

describe.skipIf(!enabled)("ffmpeg integration", () => {
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "djkit-"));
    trackA = join(dir, "a.mp3");
    trackB = join(dir, "b.mp3");
    await Promise.all([sine(trackA, 220, 40), sine(trackB, 330, 35)]);
  });
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("seam clip is cached by key", async () => {
    const first = await extractSeamClip({
      path: trackA,
      edge: "outro",
      durationSec: 40,
      seconds: 10,
      cache: { dir, key: "hashA" },
    });
    expect(first.clipPath).toBe(join(dir, "clips", "hashA_outro_10s.ogg"));
    expect(first.durationSec).toBeGreaterThan(9);
    const again = await extractSeamClip({
      path: "/does/not/exist.mp3",
      edge: "outro",
      durationSec: 40,
      seconds: 10,
      cache: { dir, key: "hashA" },
    });
    expect(again.base64).toBe(first.base64);
  });

  test("window clip pipes straight to memory", async () => {
    const clip = await extractWindowClip(trackB, 5, 4);
    expect(clip.mimeType).toBe("audio/ogg");
    expect(Buffer.from(clip.base64, "base64").subarray(0, 4).toString()).toBe("OggS");
  });

  test("renderTransition + Ogg/Opus encode", async () => {
    const out = await renderTransition({
      plan: {
        style: "filter_wash",
        outroStartSec: 30,
        introCueSec: 1,
        durationSec: 4.5,
        bassSwapAt: 0.5,
        bpmMatch: true,
        targetRateA: 1.02,
        startRateB: 0.98,
        reverbPeakWet: 30,
        filterCutoffHz: 800,
      },
      fromPath: trackA,
      toPath: trackB,
    });
    expect(out.pcm.length).toBe(Math.round(4.5 * 48000) * 2);
    expect(out.schedule.resumeToAtSec).toBeCloseTo(1 + 4.5 * 0.99);
    const ogg = await encodePcm(out.pcm, out.sampleRate, "ogg-opus");
    expect(Buffer.from(ogg.subarray(0, 4)).toString()).toBe("OggS");
  });

  test("GeminiDj end to end with a fake Decision 2", async () => {
    const seen: CreateDecisionRequest[] = [];
    const dj = createGeminiDj({
      cacheDir: dir,
      decision: {
        sdk: {
          decisions: {
            create: async (body) => {
              seen.push(body);
              return {
                answers: {
                  mix_style: { type: "choice", choice: "harmonic_blend", probabilities: {}, confidence: 0.9 },
                  outro_start: { type: "choice", choice: "last_14s", probabilities: {}, confidence: 0.9 },
                },
                usage: { total_input_tokens: 2100 },
              };
            },
          },
        },
      },
    });
    const from = { id: "a", title: "A", artist: "X", durationSec: 40, path: trackA, cacheKey: "ka" };
    const to = { id: "b", title: "B", artist: "Y", durationSec: 35, path: trackB, cacheKey: "kb" };
    const res = await dj.planOutroMix(from, to);
    expect(res.fallbackReason).toBeUndefined();
    expect(res.plan.source).toBe("gd2_outro");
    expect(res.plan.style).toBe("harmonic_blend");
    expect(res.plan.outroStartSec).toBe(26);
    expect(seen[0]?.input.filter((i) => i.type === "audio")).toHaveLength(2);

    const live = await dj.planLiveMix(from, to, 12);
    expect(live.plan.source).toBe("gd2_live");
  });
});

describe("GeminiDj without Decision 2", () => {
  test("falls back to DSP with a reason", async () => {
    const dj = createGeminiDj();
    const res = await dj.planOutroMix(
      { id: "a", durationSec: 200, bpm: 120 },
      { id: "b", durationSec: 180, bpm: 121 },
    );
    expect(res.plan.source).toBe("dsp_fallback");
    expect(res.fallbackReason).toBe("no Decision 2 client");
  });

  test("a failing Decision 2 call degrades instead of throwing", async () => {
    const warnings: string[] = [];
    const dj = createGeminiDj({
      decision: { sdk: { decisions: { create: async () => Promise.reject(new Error("boom")) } } },
      onFallback: (op) => warnings.push(op),
    });
    const res = await dj.planLiveMix(
      { id: "a", durationSec: 200, path: "/nope/a.mp3" },
      { id: "b", durationSec: 180, path: "/nope/b.mp3" },
      50,
    );
    expect(res.plan.source).toBe("dsp_live_fallback");
    expect(warnings).toEqual(["planLiveMix"]);
  });
});
