/**
 * Synthetic accelerometer traces: gravity, a sine at the step rate, and seeded
 * noise, pointed in a fixed tilted direction. Not recordings: see the header
 * of steps.test.ts for what that does and does not let a test claim.
 */

import type { MotionSample } from "../src/services/steps.ts";

export const G = 9.81;

/** mulberry32: a seeded generator, so a failing trace fails the same way twice. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export type TraceOpts = {
  seconds: number;
  /** Samples per second. */
  hz?: number;
  /** Steps per second; 0 is standing still. */
  stepHz?: number;
  /** m/s² of the stride's swing. */
  amp?: number;
  noise?: number;
  /** ± this many ms on each sample's timing. */
  jitterMs?: number;
  start?: number;
  seed?: number;
  /** Extra m/s² at a given time, for jolts. */
  extra?: (t: number) => number;
};

export function trace(o: TraceOpts): MotionSample[] {
  const hz = o.hz ?? 50;
  const random = rng(o.seed ?? 1);
  const start = o.start ?? 1_000_000;
  // A phone tilted in a pocket: gravity is not along any one axis.
  const dir = [0.3, 0.5, Math.sqrt(1 - 0.09 - 0.25)];
  const samples: MotionSample[] = [];
  for (let i = 0; i < o.seconds * hz; i++) {
    const jitter = ((random() * 2 - 1) * (o.jitterMs ?? 0)) | 0;
    const t = start + Math.round((i * 1000) / hz) + jitter;
    const s = (t - start) / 1000;
    const stride = o.stepHz ? (o.amp ?? 2.5) * Math.sin(2 * Math.PI * o.stepHz * s) : 0;
    const noise = (random() + random() + random() - 1.5) * (o.noise ?? 0.1);
    const m = G + stride + noise + (o.extra?.(t - start) ?? 0);
    samples.push({ t, x: m * dir[0]!, y: m * dir[1]!, z: m * dir[2]! });
  }
  return samples;
}
