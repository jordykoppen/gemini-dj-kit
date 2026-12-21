import { existsSync } from "node:fs";

const FALLBACK_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/run/current-system/sw/bin"];

function resolveTool(envVars: string[], name: "ffmpeg" | "ffprobe"): string {
  for (const v of envVars) {
    const configured = process.env[v]?.trim();
    if (configured) return configured;
  }
  const fromPath = Bun.which(name);
  if (fromPath) return fromPath;
  for (const dir of FALLBACK_DIRS) {
    if (existsSync(`${dir}/${name}`)) return `${dir}/${name}`;
  }
  return name;
}

/** `DJKIT_FFMPEG`, then PATH and common install dirs. */
export function resolveFfmpegBin(): string {
  return resolveTool(["DJKIT_FFMPEG"], "ffmpeg");
}

export function resolveFfprobeBin(): string {
  return resolveTool(["DJKIT_FFPROBE"], "ffprobe");
}

export function hasFfmpeg(): boolean {
  const bin = resolveFfmpegBin();
  return bin.includes("/") ? existsSync(bin) : Bun.which(bin) != null;
}

export interface SpawnResult {
  exitCode: number;
  stdout: Uint8Array;
  stderr: string;
}

export async function spawnCapture(
  cmd: string[],
  options: { timeoutMs?: number; stdin?: Uint8Array } = {},
): Promise<SpawnResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const proc = Bun.spawn(cmd, {
    stdin: options.stdin ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  if (options.stdin && proc.stdin) {
    // Write stdin concurrently with draining stdout so large payloads can't deadlock the pipes.
    const sink = proc.stdin;
    void (async () => {
      try {
        sink.write(options.stdin!);
        await sink.end();
      } catch {
        // Process exited early; its exit code/stderr reports why.
      }
    })();
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Already exited.
    }
  }, timeoutMs);

  try {
    const [out, err, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) throw new Error(`Command timed out after ${timeoutMs}ms: ${cmd[0] ?? "?"}`);
    return { exitCode, stdout: new Uint8Array(out), stderr: err };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeDurationSec(filePath: string): Promise<number> {
  const res = await spawnCapture([
    resolveFfprobeBin(),
    "-v",
    "quiet",
    "-show_entries",
    "format=duration",
    "-of",
    "default=noprint_wrappers=1:nokey=1",
    filePath,
  ]);
  if (res.exitCode !== 0) return 0;
  const val = Number.parseFloat(new TextDecoder().decode(res.stdout).trim());
  return Number.isFinite(val) && val > 0 ? Math.round(val * 1000) / 1000 : 0;
}
