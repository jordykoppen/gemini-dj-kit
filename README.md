# gemini-dj-kit

An AI DJ for Bun projects. Gemini Decision 2
(`gemini-decision-2`) listens to the end of one track and the start of the next
and answers 11 calibrated questions in one call: which technique to use, when to
start, where to cue in, how long to blend, and whether to cut bass, add reverb or
match tempo. The kit turns those answers into a concrete mix plan. If Gemini is
unavailable, it plans from BPM, key, loudness and waveform alone. It can then
render the transition to PCM.

- **Cost**: about $0.0002 per transition (60s of audio at 32 tokens/s, $0.10 per 1M tokens, no output tokens).
- **Latency**: under a second.
- **Runtime dependencies**: none. You bring a `GoogleGenAI` instance; ffmpeg and ffprobe must be on PATH (or set `DJKIT_FFMPEG` / `DJKIT_FFPROBE`).
- **Runtime**: Bun. The package ships TypeScript source (ESM, `.js` import specifiers), so it type-checks under TypeScript 5.8+ and 7 with `moduleResolution: "bundler"`, with no extra compiler flags.

| Module | What it does |
|---|---|
| `gemini-dj-kit/gd2` | The question sets and answer parsers (`build*Request` / `parse*Answers`), plus `DjDecisionClient`, a small runner with retry, budget veto and a usage hook |
| `gemini-dj-kit/plan` | Pure functions: judgment → `MixPlan`, a DSP fallback, live (skip) mixes, BPM/Camelot math, waveform edges |
| `gemini-dj-kit/audio` | ffmpeg clip extraction for Decision 2 (seam clips with an on-disk cache, in-memory window clips) |
| `gemini-dj-kit/render` | An offline renderer that runs a plan: biquad EQ and filters, hall reverb, equal-power gains. Also decode, encode and WAV helpers |
| `gemini-dj-kit` | All of the above, plus `GeminiDj`, which runs clips → Decision 2 → plan and falls back to DSP on any failure |

## Quick start

```ts
import { GoogleGenAI } from "@google/genai";
import { createGeminiDj, renderTransition, encodePcm } from "gemini-dj-kit";

const dj = createGeminiDj({
  decision: {
    sdk: new GoogleGenAI({ apiKey, apiVersion: "v1beta" }),
    onUsage: (e) => console.log(e.operation, e.costUsd, e.latencyMs),
    beforeCall: ({ estimatedCostUsd }) => budget.assert(estimatedCostUsd), // throw to veto
  },
  cacheDir: "/var/cache/myapp", // optional seam-clip cache
});

const a = { id: "a", title: "…", artist: "…", durationSec: 241.3, path: "/music/a.flac", bpm: 124, camelotKey: "8A" };
const b = { id: "b", title: "…", artist: "…", durationSec: 198.0, path: "/music/b.flac" };

const { plan, fallbackReason } = await dj.planOutroMix(a, b);
// plan: { style: "bass_swap", outroStartSec: 227.3, introCueSec: 2, durationSec: 7, bassSwapAt: 0.45, … }

const { pcm, sampleRate, schedule } = await renderTransition({ plan, fromPath: a.path, toPath: b.path });
const ogg = await encodePcm(pcm, sampleRate, "ogg-opus"); // 48 kHz Ogg/Opus, which Discord plays directly
// Play A up to schedule.playAUntilSec, then the transition, then B from schedule.resumeToAtSec.
```

Every planner takes `{ timeoutMs, signal }` (or a default `timeoutMs` on `createGeminiDj`). If Decision 2 (clip extraction included) misses the deadline or is aborted, you get the DSP plan with a `fallbackReason`, never an exception.

`renderTransition` runs the DSP (~50–100 ms of CPU per 10 s blend) on a shared Bun Worker by default, so a real-time audio clock on your thread doesn't stall. Pass `thread: "inline"` to opt out. If the worker can't start, it renders inline.

`DjDecisionClient` sends `api_version: "v1beta"` on every request by default (where the Decisions API lives), so a plain `new GoogleGenAI({ apiKey })` works. Pass `apiVersion: null` to omit it.

Other entry points:
- `dj.planLiveMix(a, b, currentTimeSec)`: mixes out mid-song, for when the listener presses Next.
- `dj.pickNext({ recent, candidates, sessionContext })`: Decision 2 picks the next track by ear from up to 15 candidates.

## The five styles

These are what `render/transition.ts` performs. The plan is plain JSON, so a native dual-deck player can run the same automation live.

| Style | What happens |
|---|---|
| `bass_swap` | A 135 Hz low shelf trades the low end from A to B around `bassSwapAt`, with a light reverb on A |
| `filter_wash` | A goes through a resonant low-pass sweeping from 18 kHz down to `filterCutoffHz`, and its reverb builds |
| `harmonic_blend` | A 1.15 kHz mid carve and a gentle air roll-off on A, for a long melodic overlap |
| `echo_drop` | A high-pass sweep and a reverb tail on A, then B drops in at about 60% |
| `phrase_kiss` | A short, clean equal-power crossfade |

With `bpmMatch`, A ramps toward `targetRateA` and B starts at `startRateB`, both preserving pitch. The renderer approximates each ramp with a constant `atempo` at its average. Over a blend of 10 seconds or less within ±5%, that difference isn't audible.

## Using your own Decision 2 runner

If you already have a Decision 2 wrapper (spend guard, tracing, retries), skip `DjDecisionClient` and borrow only the prompts:

```ts
import { buildOutroMixRequest, parseOutroMixAnswers, outroPlanFromJudgment } from "gemini-dj-kit";

const req = buildOutroMixRequest(params);            // input, questions, token estimates
const res = await myRunner.decide(req.input, req.questions);
const judgment = { ...parseOutroMixAnswers(res.answers), costUsd: res.costUsd };
const plan = outroPlanFromJudgment({ from, to, judgment, latencyMs: res.latencyMs });
```

**Do not edit question wording casually.** Decision 2 is calibrated per question. The downstream thresholds (bass cut ≥ 0.6, tempo match ≥ 0.55) are tuned against the current wording.

## Single-stream players (e.g. a Discord bot)

If your player plays one encoded stream per track (ffmpeg → Ogg/Opus → `@discordjs/voice`), you don't need an in-process mixer:

1. Probe each track's duration once (`probeDurationSec`).
2. As soon as the next track is known, `planOutroMix(current, next)` and `renderTransition` → `encodePcm(…, "ogg-opus")` in the background. Cache per pair; invalidate when the queue changes.
3. At `schedule.playAUntilSec`, swap to a stream of the rendered transition followed by the next track from `schedule.resumeToAtSec`. Swap before the old stream ends so the player doesn't also auto-advance.
4. On skip, use `planLiveMix(current, next, positionSec)` the same way, with a hard cut if it isn't ready within a second or two.

## Development

```sh
bun install
bun test                                            # ffmpeg tests skip without ffmpeg
nix shell nixpkgs#ffmpeg-headless -c bun test       # run everything
bun run typecheck
```

## License

MIT
