/**
 * gemini-dj-kit: a Gemini Decision 2 AI DJ.
 *
 *   gd2     - the DJ's ears: calibrated Decision 2 question sets + a tiny runner
 *   plan    - pure math turning judgments (or BPM/key/waveform alone) into mix plans
 *   audio   - ffmpeg clip extraction for Decision 2
 *   render  - offline transition renderer that executes a plan to PCM
 *   dj      - GeminiDj: clips -> Decision 2 -> plan, with DSP fallback
 */
export * from "./gd2/index.js";
export * from "./plan/index.js";
export * from "./audio/index.js";
export * from "./render/index.js";
export * from "./dj.js";
