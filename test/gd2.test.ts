import { describe, expect, test } from "bun:test";
import {
  buildListwiseRequest,
  buildLiveMixRequest,
  buildOutroMixRequest,
  buildTransitionRequest,
  type CreateDecisionRequest,
  type CreateDecisionResponse,
  type DecisionAnswer,
  DecisionBlockedError,
  DjDecisionClient,
  encodeQuestionKeys,
  parseOutroMixAnswers,
  parseLiveMixAnswers,
  parseTransitionAnswers,
} from "../src/index.ts";

const noul = (p: number, confidence = 0.8): DecisionAnswer => ({ type: "noul", noul: p, confidence });
const choice = (c: string, probs: Record<string, number> = { [c]: 0.9 }): DecisionAnswer => ({
  type: "choice",
  choice: c,
  probabilities: probs,
  confidence: 0.7,
});
const score = (s: number): DecisionAnswer => ({
  type: "score",
  score: s,
  probabilities: {},
  confidence: 0.6,
  legend: {},
});

function fakeSdk(
  respond: (body: CreateDecisionRequest, call: number) => CreateDecisionResponse | Promise<CreateDecisionResponse>,
) {
  const calls: CreateDecisionRequest[] = [];
  return {
    calls,
    sdk: {
      decisions: {
        create: async (body: CreateDecisionRequest) => {
          calls.push(body);
          return respond(body, calls.length);
        },
      },
    },
  };
}

const pair = {
  fromAudioBase64: "AAAA",
  toAudioBase64: "BBBB",
  mimeType: "audio/ogg",
  fromMeta: { id: "a", title: "Alpha", artist: "Ann", bpm: 124.4, camelotKey: "8A", lufs: -9.25 },
  toMeta: { id: "b", title: "Beta", artist: "Bob" },
};

describe("request builders", () => {
  test("outro mix: 11 questions, A then B audio, header carries physics", () => {
    const req = buildOutroMixRequest({ ...pair, fromDurationSec: 30, toDurationSec: 28 });
    expect(Object.keys(req.questions)).toEqual([
      "seamless_handoff",
      "timbral_clash",
      "harmonic_compatibility",
      "energy_shift",
      "mix_style",
      "outro_start",
      "intro_cue",
      "blend_length",
      "needs_bass_cut",
      "reverb_wash",
      "bpm_match_clean",
    ]);
    expect(req.input.map((i) => i.type)).toEqual(["text", "text", "audio", "text", "audio"]);
    const header = req.input[0];
    expect(header?.type === "text" && header.text).toContain("Ann — Alpha | (124 BPM, Key 8A, -9.3 LUFS)");
    expect(req.input[3]).toEqual({ type: "text", text: "INTRO OF TRACK B (first 28s):" });
    expect(req.audioSeconds).toBe(58);
    expect(req.estimatedInputTokens).toBe(
      Math.ceil(58 * 32 + req.metadataTokens + req.questionTokens),
    );
    expect(req.metadata).toEqual({ fromTrackId: "a", toTrackId: "b" });
    expect(req.operation).toBe("outro_mix_judge");
  });

  test("transition: 5 questions, default 30s+30s", () => {
    const req = buildTransitionRequest(pair);
    expect(Object.keys(req.questions)).toHaveLength(5);
    expect(req.audioSeconds).toBe(60);
  });

  test("live mix: playhead label and 7 questions", () => {
    const req = buildLiveMixRequest({
      ...pair,
      fromDurationSec: 12,
      toDurationSec: 15,
      playheadOffsetSec: 1.5,
      windowStartSec: 61.25,
    });
    expect(Object.keys(req.questions)).toHaveLength(7);
    const label = req.input[1];
    expect(label?.type === "text" && label.text).toBe(
      "TRACK A LIVE WINDOW (12.0s starting at 61.3s) — PLAYHEAD IS AT +1.5s INTO THIS CLIP:",
    );
  });

  test("listwise: cand_N options, capped at 15, needs 2", () => {
    const mk = (i: number) => ({ id: `t${i}`, title: `T${i}`, artist: "X", clipBase64: "Z" });
    const req = buildListwiseRequest({
      recentTracks: [mk(100)],
      candidates: Array.from({ length: 20 }, (_, i) => mk(i)),
      mimeType: "audio/ogg",
    });
    expect(req.candidateIds).toHaveLength(15);
    expect(req.optionIdToCandidateId.get("cand_14")).toBe("t14");
    expect(req.audioSeconds).toBe(16 * 25);
    expect(() =>
      buildListwiseRequest({ recentTracks: [], candidates: [mk(1)], mimeType: "audio/ogg" }),
    ).toThrow();
  });
});

describe("answer parsers", () => {
  test("outro mix: maps and clamps", () => {
    const s = parseOutroMixAnswers({
      seamless_handoff: noul(1.4),
      energy_shift: score(9),
      mix_style: choice("filter_wash"),
      outro_start: choice("last_20s"),
      intro_cue: choice("cue_5s"),
      blend_length: choice("extended_10s"),
      reverb_wash: score(3),
    });
    expect(s.seamlessProb).toBe(1);
    expect(s.energyShiftScore).toBe(4);
    expect(s.energyShift).toBe(1);
    expect(s.mixStyle).toBe("filter_wash");
    expect(s.outroStart).toBe("last_20s");
    expect(s.blendLength).toBe("extended_10s");
    expect(s.reverbWash).toBe(0.75);
    expect(s.timbralClash).toBe(0.5);
  });

  test("outro mix: unknown/missing answers fall back to safe defaults", () => {
    const s = parseOutroMixAnswers({ mix_style: choice("scratch_battle") });
    expect(s.mixStyle).toBe("phrase_kiss");
    expect(s.outroStart).toBe("last_8s");
    expect(s.introCue).toBe("cue_0s");
    expect(s.blendLength).toBe("medium_4s");
    expect(s.confidence).toBeCloseTo(0.7);
  });

  test("live mix and transition defaults", () => {
    expect(parseLiveMixAnswers({}).entryTiming).toBe("immediate");
    expect(parseLiveMixAnswers({}).confidence).toBe(0.5);
    expect(parseTransitionAnswers({}).transitionStyle).toBe("ambient_overlap");
  });
});

describe("DjDecisionClient", () => {
  test("encodes non-conforming question ids and decodes answers", () => {
    const { wire, wireToOrig } = encodeQuestionKeys({
      "sonic.warmth": { type: "noul", instructions: "x" },
      sonic__warmth: { type: "noul", instructions: "y" },
    });
    expect(Object.keys(wire)).toEqual(["sonic__warmth", "sonic__warmth_0"]);
    expect(wireToOrig.get("sonic__warmth")).toBe("sonic.warmth");
  });

  test("judgeOutroMix: one call, cost from reported tokens, usage hook", async () => {
    const usage: unknown[] = [];
    const { sdk, calls } = fakeSdk(() => ({
      answers: { mix_style: choice("bass_swap"), needs_bass_cut: noul(0.9) },
      usage: { total_input_tokens: 2000 },
    }));
    const client = new DjDecisionClient({ sdk, onUsage: (e) => usage.push(e) });
    const j = await client.judgeOutroMix(pair);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe("gemini-decision-2");
    expect(j.mixStyle).toBe("bass_swap");
    expect(j.needsBassCutProb).toBe(0.9);
    expect(j.inputTokens).toBe(2000);
    expect(j.costUsd).toBeCloseTo(0.0002, 10);
    expect(usage).toHaveLength(1);
  });

  test("retries 429 then succeeds; does not retry 400", async () => {
    const flaky = fakeSdk((_, n) => {
      if (n === 1) throw Object.assign(new Error("rate"), { status: 429 });
      return { answers: {} };
    });
    const client = new DjDecisionClient({ sdk: flaky.sdk, retry: { sleep: async () => {} } });
    await client.judgeTransition(pair);
    expect(flaky.calls).toHaveLength(2);

    const bad = fakeSdk(() => {
      throw Object.assign(new Error("bad"), { status: 400 });
    });
    const c2 = new DjDecisionClient({ sdk: bad.sdk, retry: { sleep: async () => {} } });
    await expect(c2.judgeTransition(pair)).rejects.toThrow("bad");
    expect(bad.calls).toHaveLength(1);
  });

  test("blocked input throws DecisionBlockedError", async () => {
    const { sdk } = fakeSdk(() => ({ prompt_feedback: { block_reason: "SAFETY" } }));
    await expect(new DjDecisionClient({ sdk }).judgeOutroMix(pair)).rejects.toBeInstanceOf(
      DecisionBlockedError,
    );
  });

  test("beforeCall can veto on budget", async () => {
    const { sdk, calls } = fakeSdk(() => ({ answers: {} }));
    const client = new DjDecisionClient({
      sdk,
      beforeCall: ({ estimatedCostUsd }) => {
        if (estimatedCostUsd > 0) throw new Error("over budget");
      },
    });
    await expect(client.judgeOutroMix(pair)).rejects.toThrow("over budget");
    expect(calls).toHaveLength(0);
  });

  test("listwise: single candidate short-circuits, many map back to ids", async () => {
    const { sdk, calls } = fakeSdk(() => ({
      answers: {
        next_track: choice("cand_1", { cand_0: 0.2, cand_1: 0.8 }),
        flow_confidence: score(3),
      },
    }));
    const client = new DjDecisionClient({ sdk });
    const mk = (id: string) => ({ id, title: id, artist: "X", clipBase64: "Z" });
    const solo = await client.pickNextTrackListwise({
      recentTracks: [],
      candidates: [mk("only")],
      mimeType: "audio/ogg",
    });
    expect(solo.chosenCandidateId).toBe("only");
    expect(calls).toHaveLength(0);

    const pick = await client.pickNextTrackListwise({
      recentTracks: [mk("r")],
      candidates: [mk("x"), mk("y")],
      mimeType: "audio/ogg",
    });
    expect(pick.chosenCandidateId).toBe("y");
    expect(pick.rankedCandidates[0]).toEqual({ candidateId: "y", probability: 0.8 });
    expect(pick.flowConfidence).toBe(0.75);
  });
});
