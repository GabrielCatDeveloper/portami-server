// Server status tracking.
// Three states:
//   normal    - healthy, all endpoints respond quickly
//   saturated  - overloaded, requests are slow or throttled
//   stopped   - degraded: read-only mode or fully offline
//
// The app polls /health and uses the status to decide routing.
//
// Transitions are driven by:
//   - Active in-flight request count vs. saturation threshold
//   - p95 latency vs. latency threshold
//   - Manual admin override (POST /admin/status)
//   - Self-check: if the server has been up < 60s after a forced restart, it's "stopped" until warm

import type { ServerStatus } from './types.ts';

type StatusConfig = {
  saturationInFlight: number;
  saturationP95Ms: number;
};

const cfg: StatusConfig = {
  saturationInFlight: Number(
    Deno.env.get('PORTAMI_SATURATION_INFLIGHT') ?? 200,
  ),
  saturationP95Ms: Number(Deno.env.get('PORTAMI_SATURATION_P95') ?? 1500),
};

let manual: ServerStatus | null = null;
let startedAt = Date.now();

let inFlight = 0;
const latencies: number[] = []; // rolling window of recent request latencies

// Warmup grace period after server start, during which we report 'stopped'.
// Set to 0 in tests via PORTAMI_WARMUP_MS=0.
const warmupMs = Number(Deno.env.get('PORTAMI_WARMUP_MS') ?? 10_000);

export function setManualStatus(s: ServerStatus | null) {
  manual = s;
}

export function getManualStatus(): ServerStatus | null {
  return manual;
}

export function getStartedAt(): number {
  return startedAt;
}

export function resetStartedAt() {
  startedAt = Date.now();
}

export function beginRequest(): number {
  inFlight++;
  return performance.now();
}

export function endRequest(start: number) {
  inFlight = Math.max(0, inFlight - 1);
  const lat = performance.now() - start;
  latencies.push(lat);
  // keep last 200 latencies
  if (latencies.length > 200) latencies.shift();
}

export function currentStatus(): ServerStatus {
  if (manual) return manual;

  // recently restarted → report stopped until warm
  if (Date.now() - startedAt < warmupMs) return 'stopped';

  const p95 = computeP95(latencies);
  if (inFlight > cfg.saturationInFlight || p95 > cfg.saturationP95Ms) {
    return 'saturated';
  }
  return 'normal';
}

function computeP95(samples: number[]): number {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.floor(sorted.length * 0.95);
  return sorted[Math.min(idx, sorted.length - 1)];
}

export function metricsSnapshot() {
  return {
    inFlight,
    p95Ms: computeP95(latencies),
    samples: latencies.length,
  };
}
