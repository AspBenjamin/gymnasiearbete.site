import { performance } from 'node:perf_hooks';

const windowMs = 5 * 60_000;
const maxSamples = 4096;

export function createResponseTimes() {
  const timestamps = new Float64Array(maxSamples);
  const durations = new Float64Array(maxSamples);
  let next = 0;
  let size = 0;

  return {
    record(durationMs, now = performance.now()) {
      timestamps[next] = now;
      durations[next] = durationMs;
      // Äldsta mätningen skrivs över när bufferten är full.
      next = (next + 1) % maxSamples;
      size = Math.min(size + 1, maxSamples);
    },
    snapshot(now = performance.now()) {
      const samples = [];
      const cutoff = now - windowMs;
      for (let offset = 1; offset <= size; offset++) {
        const index = (next - offset + maxSamples) % maxSamples;
        if (timestamps[index] <= cutoff) break;
        samples.push(durations[index]);
      }
      const count = samples.length;
      if (!count) return { count, maxSamples, windowMs, medianMs: null, p95Ms: null };

      samples.sort((a, b) => a - b);
      const middle = (count - 1) / 2;
      const medianMs = (samples[Math.floor(middle)] + samples[Math.ceil(middle)]) / 2;
      const p95Ms = samples[Math.ceil(0.95 * count) - 1];
      return { count, maxSamples, windowMs, medianMs: Math.round(medianMs), p95Ms: Math.round(p95Ms) };
    }
  };
}
