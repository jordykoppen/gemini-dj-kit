/**
 * ffmpeg decode/encode around the pure renderer, plus the file-level
 * `renderTransition` most hosts call.
 */
import { resolveFfmpegBin, spawnCapture } from "../audio/ffmpeg.js";
import { renderTransitionPcmOffThread } from "./offthread.js";
import {
  deckRates,
  type RenderablePlan,
  renderTransitionPcm,
  STEREO,
  type TransitionSchedule,
  transitionSchedule,
} from "./transition.js";

export const DEFAULT_SAMPLE_RATE = 48_000;

/** `atempo` args for a tempo factor (plans keep it within 0.95..1.05, inside atempo's 0.5..2 range). */
function atempoFilter(tempo: number): string[] {
  if (Math.abs(tempo - 1) < 0.0005) return [];
  return ["-af", `atempo=${tempo.toFixed(5)}`];
}

/**
 * Decodes `outSec` seconds of output from `path`, starting at `startSec`, as
 * interleaved stereo f32 at `sampleRate`. With `tempo != 1`, `outSec * tempo`
 * seconds of source are time-stretched (pitch preserved) into `outSec`.
 * Always returns exactly `round(outSec * sampleRate)` frames (zero-padded past EOF).
 */
export async function decodeSegment(params: {
  path: string;
  startSec: number;
  outSec: number;
  sampleRate?: number;
  tempo?: number;
}): Promise<Float32Array> {
  const sr = params.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const tempo = params.tempo ?? 1;
  const frames = Math.max(0, Math.round(params.outSec * sr));
  const out = new Float32Array(frames * STEREO);
  if (frames === 0) return out;

  const res = await spawnCapture([
    resolveFfmpegBin(),
    "-nostdin",
    "-v",
    "error",
    ...(params.startSec > 0 ? ["-ss", params.startSec.toFixed(3)] : []),
    "-t",
    (params.outSec * tempo + 0.05).toFixed(3),
    "-i",
    params.path,
    "-vn",
    ...atempoFilter(tempo),
    "-ac",
    String(STEREO),
    "-ar",
    String(sr),
    "-f",
    "f32le",
    "pipe:1",
  ]);
  if (res.exitCode !== 0) {
    throw new Error(`ffmpeg failed decoding "${params.path}" (exit ${res.exitCode}): ${res.stderr.trim()}`);
  }
  const usable = res.stdout.byteLength - (res.stdout.byteLength % 4);
  const decoded = new Float32Array(res.stdout.slice(0, usable).buffer);
  out.set(decoded.subarray(0, Math.min(decoded.length, out.length)));
  return out;
}

export interface RenderedTransition {
  /** Interleaved stereo f32. */
  pcm: Float32Array;
  sampleRate: number;
  schedule: TransitionSchedule;
}

/**
 * Decodes both overlap segments and renders the transition. Splice the result
 * as: A[..schedule.playAUntilSec] + pcm + B[schedule.resumeToAtSec..].
 */
export async function renderTransition(params: {
  plan: RenderablePlan;
  fromPath: string;
  toPath: string;
  sampleRate?: number;
  gainA?: number;
  gainB?: number;
  /**
   * `worker` (default) runs the DSP (~50-100 ms of CPU per 10 s blend) on a
   * shared Bun Worker so a real-time audio clock on the caller's thread never
   * stalls; `inline` runs it on the calling thread.
   */
  thread?: "worker" | "inline";
}): Promise<RenderedTransition> {
  const sampleRate = params.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const schedule = transitionSchedule(params.plan);
  const { rateA, rateB } = deckRates(params.plan);
  const [a, b] = await Promise.all([
    decodeSegment({
      path: params.fromPath,
      startSec: schedule.playAUntilSec,
      outSec: schedule.transitionSec,
      sampleRate,
      tempo: rateA,
    }),
    decodeSegment({
      path: params.toPath,
      startSec: schedule.bStartSec,
      outSec: schedule.transitionSec,
      sampleRate,
      tempo: rateB,
    }),
  ]);
  const options = { sampleRate, gainA: params.gainA, gainB: params.gainB };
  const pcm =
    params.thread === "inline"
      ? renderTransitionPcm(params.plan, a, b, options)
      : await renderTransitionPcmOffThread(params.plan, a, b, options);
  return { pcm, sampleRate, schedule };
}

/** Interleaved stereo f32 -> 16-bit PCM WAV bytes (no ffmpeg needed). */
export function pcmToWav(pcm: Float32Array, sampleRate: number, channels = STEREO): Uint8Array {
  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const ascii = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) v.setUint8(off + i, s.charCodeAt(i));
  };
  ascii(0, "RIFF");
  v.setUint32(4, 36 + dataBytes, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * 2, true);
  v.setUint16(32, channels * 2, true);
  v.setUint16(34, 16, true);
  ascii(36, "data");
  v.setUint32(40, dataBytes, true);
  for (let i = 0; i < pcm.length; i += 1) {
    const s = Math.max(-1, Math.min(1, pcm[i] ?? 0));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}

export type EncodeFormat = "ogg-opus" | "mp3" | "wav";

/**
 * Encodes interleaved stereo f32 through ffmpeg. `ogg-opus` at 48 kHz is
 * what @discordjs/voice plays as `StreamType.OggOpus` without re-encoding.
 */
export async function encodePcm(
  pcm: Float32Array,
  sampleRate: number,
  format: EncodeFormat,
  options: { bitrate?: string } = {},
): Promise<Uint8Array> {
  if (format === "wav") return pcmToWav(pcm, sampleRate);
  const codec =
    format === "ogg-opus"
      ? ["-c:a", "libopus", "-b:a", options.bitrate ?? "192k", "-ar", "48000", "-f", "ogg"]
      : ["-c:a", "libmp3lame", "-b:a", options.bitrate ?? "256k", "-f", "mp3"];
  const res = await spawnCapture(
    [
      resolveFfmpegBin(),
      "-nostdin",
      "-v",
      "error",
      "-f",
      "f32le",
      "-ar",
      String(sampleRate),
      "-ac",
      String(STEREO),
      "-i",
      "pipe:0",
      ...codec,
      "pipe:1",
    ],
    { stdin: new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength) },
  );
  if (res.exitCode !== 0) {
    throw new Error(`ffmpeg failed encoding ${format} (exit ${res.exitCode}): ${res.stderr.trim()}`);
  }
  return res.stdout;
}
