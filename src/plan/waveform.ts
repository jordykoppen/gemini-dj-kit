import { roundTo } from "./math.js";

export interface WaveformEdgeSummary {
  /** RMS of the normalized peaks in the edge window. */
  rms: number;
  /** Leading (intro) or trailing (outro) near-silence, seconds. */
  silenceSec: number;
  /** Short text, e.g. `outro RMS 0.21, fades gently, trailing quiet 1.2s`. */
  summary: string;
}

/**
 * Reads the first/last ~35s of a normalized peak envelope: loudness, shape
 * and dead air. This is what the DSP fallback plans from when Decision 2 is
 * unavailable.
 */
export function analyzeWaveformEdge(
  peaks: ArrayLike<number> | null | undefined,
  durationSec: number,
  edge: "intro" | "outro",
): WaveformEdgeSummary {
  const all = peaks ? Array.from(peaks) : [];
  if (all.length === 0 || durationSec <= 0) {
    return { rms: 0.25, silenceSec: 0, summary: "no waveform peaks available" };
  }

  const windowSec = Math.min(35, durationSec);
  const windowBins = Math.max(1, Math.round((windowSec / durationSec) * all.length));
  const slice = edge === "intro" ? all.slice(0, windowBins) : all.slice(-windowBins);
  const binDurSec = windowSec / Math.max(1, slice.length);

  let sqSum = 0;
  for (const p of slice) sqSum += p * p;
  const rms = Math.sqrt(sqSum / Math.max(1, slice.length));

  const silenceThreshold = 0.085;
  let silentBins = 0;
  if (edge === "intro") {
    for (let i = 0; i < slice.length; i += 1) {
      if ((slice[i] ?? 0) < silenceThreshold) silentBins += 1;
      else break;
    }
  } else {
    for (let i = slice.length - 1; i >= 0; i -= 1) {
      if ((slice[i] ?? 0) < silenceThreshold) silentBins += 1;
      else break;
    }
  }
  const silenceSec = Math.min(windowSec * 0.5, silentBins * binDurSec);

  const avg = (arr: number[]) => arr.reduce((s, v) => s + v, 0) / Math.max(1, arr.length);
  const startAvg = avg(slice.slice(0, Math.max(1, Math.floor(slice.length / 4))));
  const endAvg = avg(slice.slice(Math.max(0, Math.floor((slice.length * 3) / 4))));

  const shape =
    edge === "outro"
      ? endAvg < startAvg * 0.55
        ? "fades gently"
        : endAvg > startAvg * 0.9
          ? "holds steady energy"
          : "tapers gradually"
      : startAvg > endAvg * 0.85
        ? "strong immediate opening"
        : startAvg < endAvg * 0.45
          ? "builds up gradually"
          : "balanced entry";

  const silenceNote =
    silenceSec >= 0.4
      ? edge === "intro"
        ? `, leading quiet ${silenceSec.toFixed(1)}s`
        : `, trailing quiet ${silenceSec.toFixed(1)}s`
      : "";

  return {
    rms: roundTo(rms, 3),
    silenceSec: roundTo(silenceSec, 2),
    summary: `${edge} RMS ${rms.toFixed(2)}, ${shape}${silenceNote}`,
  };
}
