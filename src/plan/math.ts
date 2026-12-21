export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function parseCamelotKey(
  key: string | null | undefined,
): { number: number; letter: "A" | "B" } | null {
  if (!key) return null;
  const m = key.trim().match(/^(\d{1,2})([AB])$/i);
  if (!m?.[1] || !m[2]) return null;
  const number = Number.parseInt(m[1], 10);
  if (number < 1 || number > 12) return null;
  return { number, letter: m[2].toUpperCase() as "A" | "B" };
}

/**
 * Harmonic step distance on the Camelot wheel: 0 = same key, 1 = adjacent
 * fifth or relative major/minor, up to 7. `null` if either key is unknown.
 */
export function camelotDistance(
  keyA: string | null | undefined,
  keyB: string | null | undefined,
): number | null {
  const a = parseCamelotKey(keyA);
  const b = parseCamelotKey(keyB);
  if (!a || !b) return null;
  const rawDiff = Math.abs(a.number - b.number);
  return Math.min(rawDiff, 12 - rawDiff) + (a.letter === b.letter ? 0 : 1);
}

/**
 * Relative tempo gap between A and B, also trying B at double/half time
 * (a 70 BPM half-time groove mixes fine into 140).
 */
export function getEffectiveBpmDiffRatio(
  bpmA: number | null | undefined,
  bpmB: number | null | undefined,
): { diffRatio: number; effectiveBpmB: number } | null {
  if (!bpmA || !bpmB || bpmA <= 0 || bpmB <= 0) return null;
  let best = bpmB;
  let bestDiff = Math.abs(bpmB - bpmA) / bpmA;
  for (const c of [bpmB * 2, bpmB * 0.5]) {
    const d = Math.abs(c - bpmA) / bpmA;
    if (d < bestDiff) {
      bestDiff = d;
      best = c;
    }
  }
  return { diffRatio: bestDiff, effectiveBpmB: best };
}

/** Beatmatching is only attempted within 6% (the renderer clamps rates to ±5%). */
export const BEATMATCH_MAX_DIFF_RATIO = 0.06;

/**
 * Meet-in-the-middle tempo ramp: A drifts to the midpoint tempo, B starts
 * there and drifts back to its native rate.
 */
export function computeBpmMatchRates(
  bpmA: number | null | undefined,
  bpmB: number | null | undefined,
  requestedMatch: boolean,
): { bpmMatch: boolean; targetRateA: number; startRateB: number } {
  const rel = getEffectiveBpmDiffRatio(bpmA, bpmB);
  if (!requestedMatch || !rel || !bpmA || rel.diffRatio > BEATMATCH_MAX_DIFF_RATIO) {
    return { bpmMatch: false, targetRateA: 1.0, startRateB: 1.0 };
  }
  const targetBpm = (bpmA + rel.effectiveBpmB) / 2;
  return {
    bpmMatch: true,
    targetRateA: roundTo(clampNumber(targetBpm / bpmA, 0.95, 1.05), 3),
    startRateB: roundTo(clampNumber(targetBpm / rel.effectiveBpmB, 0.95, 1.05), 3),
  };
}

export function sanitizeDjNote(raw: string): string {
  const cleaned = raw.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Smooth crossfade bridging outro into intro";
  return cleaned.length <= 90 ? cleaned : `${cleaned.slice(0, 89).trimEnd()}…`;
}

export function formatMmSs(totalSec: number): string {
  const clamped = Math.max(0, Math.floor(totalSec));
  return `${Math.floor(clamped / 60)}:${String(clamped % 60).padStart(2, "0")}`;
}
