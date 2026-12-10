// Pure 2D angle and interpolation helpers shared across behavior rules without depending on any map.

export function angleDiff(a: number, b: number): number {
  let d = (a - b) % (2 * Math.PI);
  if (d > Math.PI) d -= 2 * Math.PI;
  if (d <= -Math.PI) d += 2 * Math.PI;
  return d;
}

export function lerpAngle(a: number, b: number, t: number): number {
  return a + angleDiff(b, a) * t;
}

/** Turns heading `from` toward `to` the shorter way by at most `maxStep` radians, landing exactly on `to` when it
 *  is within reach (so a walker that has finished turning faces exactly along its way). */
export function turnToward(from: number, to: number, maxStep: number): number {
  const d = angleDiff(to, from);
  if (Math.abs(d) <= maxStep) return to;
  return from + (d > 0 ? maxStep : -maxStep);
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0 || 1), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Deterministic softmax discrete choice over utilities given a uniform draw u in [0, 1). */
export function logitChoose(utilities: readonly number[], temperature: number, u: number): number {
  if (utilities.length === 0) return -1;
  if (utilities.length === 1) return 0;
  const invT = 1 / Math.max(1e-4, temperature);
  let maxU = -Infinity;
  for (let i = 0; i < utilities.length; i += 1) {
    if (utilities[i] > maxU) maxU = utilities[i];
  }
  let sum = 0;
  const weights = new Float64Array(utilities.length);
  for (let i = 0; i < utilities.length; i += 1) {
    const w = Math.exp(clamp((utilities[i] - maxU) * invT, -40, 0));
    weights[i] = w;
    sum += w;
  }
  if (sum <= 0) return 0;
  let target = clamp(u, 0, 0.999999999) * sum;
  for (let i = 0; i < weights.length; i += 1) {
    target -= weights[i];
    if (target <= 0) return i;
  }
  return weights.length - 1;
}
