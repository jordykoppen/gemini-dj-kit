/**
 * Small low-bitrate Ogg/Opus clips for Decision 2. GD2 hears 32 tokens/s
 * regardless of bitrate, so mono 16-24 kHz Opus is all it needs and keeps
 * requests small and fast.
 */
import { mkdir, rename, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeDurationSec, resolveFfmpegBin, spawnCapture } from "./ffmpeg.js";

export interface AudioClip {
  base64: string;
  mimeType: "audio/ogg";
  durationSec: number;
  /** Set when the clip was cached on disk. */
  clipPath?: string;
}

export interface ClipCache {
  /** Clips are stored under `${dir}/clips/`. */
  dir: string;
  /** Stable per-file key, e.g. a content hash. Sanitized to `[A-Za-z0-9_-]`. */
  key: string;
}

function sanitizeKey(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "");
  if (!cleaned) throw new Error("Invalid clip cache key: needs alphanumeric characters");
  return cleaned;
}

function tmpName(dir: string, tag: string): string {
  return join(dir, `.tmp_${tag}_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.ogg`);
}

async function safeUnlink(path: string): Promise<void> {
  await unlink(path).catch(() => {});
}

function opusArgs(sampleRate: number, bitrate: string): string[] {
  return [
    "-vn",
    "-ac",
    "1",
    "-ar",
    String(sampleRate),
    "-c:a",
    "libopus",
    "-b:a",
    bitrate,
    "-vbr",
    "on",
    "-application",
    "audio",
    "-f",
    "ogg",
  ];
}

async function readCached(path: string, fallbackSec: number): Promise<AudioClip | null> {
  const file = Bun.file(path);
  if (!(await file.exists()) || file.size === 0) return null;
  const bytes = new Uint8Array(await file.arrayBuffer());
  const probed = await probeDurationSec(path);
  return {
    base64: Buffer.from(bytes).toString("base64"),
    mimeType: "audio/ogg",
    durationSec: probed > 0 ? probed : fallbackSec,
    clipPath: path,
  };
}

/**
 * First (`intro`) or last (`outro`) `seconds` of a track as 28 kbps mono Opus,
 * for outro->intro seam judging. With `cache`, stored at
 * `${cache.dir}/clips/${key}_${edge}_${seconds}s.ogg` and reused.
 */
export async function extractSeamClip(params: {
  path: string;
  edge: "intro" | "outro";
  durationSec: number;
  seconds?: number;
  cache?: ClipCache;
}): Promise<AudioClip> {
  const clipSeconds = Math.max(1, Math.round(params.seconds ?? 30));
  const expectedSec = Math.min(clipSeconds, Math.max(0, params.durationSec));
  const ffmpeg = resolveFfmpegBin();

  const encode = (seek: string[], duration: string[], out: string) =>
    spawnCapture([
      ffmpeg,
      "-y",
      "-nostdin",
      "-v",
      "error",
      ...seek,
      "-i",
      params.path,
      ...duration,
      ...opusArgs(24000, "28k"),
      out,
    ]);

  const startSec = Math.max(0, params.durationSec - clipSeconds);
  const primarySeek =
    params.edge === "outro" && startSec > 0 ? ["-ss", startSec.toFixed(3)] : [];

  let finalPath: string | undefined;
  let outPath: string;
  let dir: string;
  if (params.cache) {
    dir = join(params.cache.dir, "clips");
    await mkdir(dir, { recursive: true });
    finalPath = join(dir, `${sanitizeKey(params.cache.key)}_${params.edge}_${clipSeconds}s.ogg`);
    const cached = await readCached(finalPath, expectedSec);
    if (cached) return cached;
  } else {
    dir = tmpdir();
  }
  outPath = tmpName(dir, params.edge);

  try {
    let res = await encode(primarySeek, ["-t", String(clipSeconds)], outPath);
    let file = Bun.file(outPath);
    if (
      params.edge === "outro" &&
      (res.exitCode !== 0 || !(await file.exists()) || file.size === 0)
    ) {
      // Duration metadata was off; let ffmpeg seek from the real end instead.
      await safeUnlink(outPath);
      res = await encode(["-sseof", `-${clipSeconds}`], [], outPath);
      file = Bun.file(outPath);
    }
    if (res.exitCode !== 0 || !(await file.exists()) || file.size === 0) {
      throw new Error(
        `ffmpeg failed extracting ${params.edge} clip for "${params.path}" (exit ${res.exitCode}): ${res.stderr.trim()}`,
      );
    }

    if (finalPath) {
      await rename(outPath, finalPath);
      return (await readCached(finalPath, expectedSec))!;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
      base64: Buffer.from(bytes).toString("base64"),
      mimeType: "audio/ogg",
      durationSec: expectedSec,
    };
  } finally {
    await safeUnlink(outPath);
  }
}

/**
 * A short window of a track straight into memory (mono 16 kHz 24 kbps Opus),
 * used for live mid-song mixes and listwise next-track auditions.
 */
export async function extractWindowClip(
  path: string,
  startSec: number,
  durationSec: number,
): Promise<AudioClip> {
  const start = Number.isFinite(startSec) ? Math.max(0, startSec) : 0;
  const dur = Number.isFinite(durationSec) ? Math.max(0.5, durationSec) : 12;
  const ffmpeg = resolveFfmpegBin();
  const args = (out: string, overwrite: boolean) => [
    ffmpeg,
    ...(overwrite ? ["-y"] : []),
    "-nostdin",
    "-v",
    "error",
    "-threads",
    "1",
    ...(start > 0 ? ["-ss", start.toFixed(3)] : []),
    "-i",
    path,
    "-t",
    dur.toFixed(3),
    ...opusArgs(16000, "24k"),
    out,
  ];
  const durationOut = Math.round(dur * 1000) / 1000;

  const piped = await spawnCapture(args("pipe:1", false), { timeoutMs: 10_000 });
  if (piped.exitCode === 0 && piped.stdout.byteLength > 0) {
    return {
      base64: Buffer.from(piped.stdout).toString("base64"),
      mimeType: "audio/ogg",
      durationSec: durationOut,
    };
  }

  // Some containers refuse to mux to a pipe; retry through a temp file.
  const tmp = tmpName(tmpdir(), "window");
  try {
    const res = await spawnCapture(args(tmp, true), { timeoutMs: 10_000 });
    const file = Bun.file(tmp);
    if (res.exitCode !== 0 || !(await file.exists()) || file.size === 0) {
      throw new Error(
        `ffmpeg failed extracting window clip for "${path}" (exit ${res.exitCode}): ${res.stderr.trim() || piped.stderr.trim()}`,
      );
    }
    return {
      base64: Buffer.from(new Uint8Array(await file.arrayBuffer())).toString("base64"),
      mimeType: "audio/ogg",
      durationSec: durationOut,
    };
  } finally {
    await safeUnlink(tmp);
  }
}
