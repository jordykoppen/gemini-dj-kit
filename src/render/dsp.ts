/**
 * Minimal DSP building blocks for the offline transition renderer: RBJ
 * biquads with per-block coefficient automation and a Freeverb-style stereo
 * reverb. Plain Float32 math, no native deps.
 */

export type BiquadKind = "lowshelf" | "peaking" | "lowpass" | "highpass";

export interface BiquadParams {
  kind: BiquadKind;
  freq: number;
  /** Shelf/peak gain in dB (ignored by lowpass/highpass). */
  gainDb?: number;
  /** Quality factor for lowpass/highpass/peaking. */
  q?: number;
}

/** Keeps a cutoff safely below Nyquist. */
export function safeCutoff(freq: number, sampleRate: number): number {
  return Math.max(10, Math.min(freq, sampleRate * 0.45));
}

/** Direct-form I biquad, one instance per channel. */
export class Biquad {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(private readonly sampleRate: number) {}

  set(p: BiquadParams): void {
    const fs = this.sampleRate;
    const f = safeCutoff(p.freq, fs);
    const w0 = (2 * Math.PI * f) / fs;
    const cosw = Math.cos(w0);
    const sinw = Math.sin(w0);
    const q = p.q ?? Math.SQRT1_2;
    const A = 10 ** ((p.gainDb ?? 0) / 40);
    let b0: number;
    let b1: number;
    let b2: number;
    let a0: number;
    let a1: number;
    let a2: number;

    switch (p.kind) {
      case "lowpass": {
        const alpha = sinw / (2 * q);
        b0 = (1 - cosw) / 2;
        b1 = 1 - cosw;
        b2 = (1 - cosw) / 2;
        a0 = 1 + alpha;
        a1 = -2 * cosw;
        a2 = 1 - alpha;
        break;
      }
      case "highpass": {
        const alpha = sinw / (2 * q);
        b0 = (1 + cosw) / 2;
        b1 = -(1 + cosw);
        b2 = (1 + cosw) / 2;
        a0 = 1 + alpha;
        a1 = -2 * cosw;
        a2 = 1 - alpha;
        break;
      }
      case "peaking": {
        const alpha = sinw / (2 * q);
        b0 = 1 + alpha * A;
        b1 = -2 * cosw;
        b2 = 1 - alpha * A;
        a0 = 1 + alpha / A;
        a1 = -2 * cosw;
        a2 = 1 - alpha / A;
        break;
      }
      case "lowshelf": {
        // Shelf slope S = 1.
        const alpha = (sinw / 2) * Math.SQRT2;
        const sqA = 2 * Math.sqrt(A) * alpha;
        b0 = A * (A + 1 - (A - 1) * cosw + sqA);
        b1 = 2 * A * (A - 1 - (A + 1) * cosw);
        b2 = A * (A + 1 - (A - 1) * cosw - sqA);
        a0 = A + 1 + (A - 1) * cosw + sqA;
        a1 = -2 * (A - 1 + (A + 1) * cosw);
        a2 = A + 1 + (A - 1) * cosw - sqA;
        break;
      }
    }
    this.b0 = b0 / a0;
    this.b1 = b1 / a0;
    this.b2 = b2 / a0;
    this.a1 = a1 / a0;
    this.a2 = a2 / a0;
  }

  process(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

class Comb {
  private readonly buf: Float32Array;
  private idx = 0;
  private store = 0;
  constructor(size: number, private readonly feedback: number, private readonly damp: number) {
    this.buf = new Float32Array(size);
  }
  process(x: number): number {
    const out = this.buf[this.idx]!;
    this.store = out * (1 - this.damp) + this.store * this.damp;
    this.buf[this.idx] = x + this.store * this.feedback;
    this.idx = (this.idx + 1) % this.buf.length;
    return out;
  }
}

class Allpass {
  private readonly buf: Float32Array;
  private idx = 0;
  constructor(size: number) {
    this.buf = new Float32Array(size);
  }
  process(x: number): number {
    const b = this.buf[this.idx]!;
    this.buf[this.idx] = x + b * 0.5;
    this.idx = (this.idx + 1) % this.buf.length;
    return b - x;
  }
}

const COMB_TUNING = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLPASS_TUNING = [556, 441, 341, 225];
const STEREO_SPREAD = 23;

/**
 * Freeverb-style hall (8 combs + 4 allpasses per channel). Tunings are for
 * 44.1 kHz and scaled to the actual rate.
 */
export class HallReverb {
  private readonly combsL: Comb[];
  private readonly combsR: Comb[];
  private readonly apL: Allpass[];
  private readonly apR: Allpass[];

  constructor(sampleRate: number, roomSize = 0.86, damping = 0.28) {
    const scale = sampleRate / 44100;
    const fb = 0.7 + roomSize * 0.28;
    this.combsL = COMB_TUNING.map((t) => new Comb(Math.round(t * scale), fb, damping));
    this.combsR = COMB_TUNING.map((t) => new Comb(Math.round((t + STEREO_SPREAD) * scale), fb, damping));
    this.apL = ALLPASS_TUNING.map((t) => new Allpass(Math.round(t * scale)));
    this.apR = ALLPASS_TUNING.map((t) => new Allpass(Math.round((t + STEREO_SPREAD) * scale)));
  }

  /** Returns the 100%-wet signal for one stereo frame. */
  process(l: number, r: number): [number, number] {
    const input = (l + r) * 0.015;
    let outL = 0;
    let outR = 0;
    for (let i = 0; i < this.combsL.length; i += 1) {
      outL += this.combsL[i]!.process(input);
      outR += this.combsR[i]!.process(input);
    }
    for (let i = 0; i < this.apL.length; i += 1) {
      outL = this.apL[i]!.process(outL);
      outR = this.apR[i]!.process(outR);
    }
    return [outL, outR];
  }
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  if (edge1 === edge0) return x < edge0 ? 0 : 1;
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/** Exponential (perceptually linear) frequency sweep. */
export function logSweep(from: number, to: number, t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return Math.exp(Math.log(from) + (Math.log(to) - Math.log(from)) * c);
}

export function clamp(v: number, lo: number, hi: number): number {
  return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : lo;
}
