import type { AudioListenerState } from "./interface";

export interface SpatializationResult {
  distance: number;
  gain: number;
  pan: number;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function length3(v: [number, number, number]): number {
  return Math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2]);
}

function normalize3(v: [number, number, number], fallback: [number, number, number]): [number, number, number] {
  const len = length3(v);
  if (len <= 1e-8) return fallback;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(a: [number, number, number], b: [number, number, number]): [number, number, number] {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function dot3(a: [number, number, number], b: [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function rotateVectorByQuaternion(
  v: [number, number, number],
  q: [number, number, number, number],
): [number, number, number] {
  const [x, y, z, w] = q;
  const tx = 2 * (y * v[2] - z * v[1]);
  const ty = 2 * (z * v[0] - x * v[2]);
  const tz = 2 * (x * v[1] - y * v[0]);
  return [
    v[0] + w * tx + y * tz - z * ty,
    v[1] + w * ty + z * tx - x * tz,
    v[2] + w * tz + x * ty - y * tx,
  ];
}

/** Listener forward vector. Four-component orientations are quaternions rotating
 * world-forward [0,0,-1]; three-component orientations are treated as a forward
 * vector for compatibility with the original API shape. */
export function listenerForward(orientation: AudioListenerState["orientation"]): [number, number, number] {
  if (orientation.length === 4) {
    const q = orientation as [number, number, number, number];
    return normalize3(rotateVectorByQuaternion([0, 0, -1], q), [0, 0, -1]);
  }
  return normalize3(orientation as [number, number, number], [0, 0, -1]);
}

/** Inverse-distance attenuation with a linear fade to silence at maxDistance.
 * Inside minDistance the gain is 1; outside maxDistance it is 0. */
export function computeDistanceAttenuation(
  distance: number,
  minDistance: number,
  maxDistance: number,
  rolloffFactor: number,
): number {
  const minD = Math.max(0.0001, minDistance);
  const maxD = Math.max(minD, maxDistance);
  if (distance <= minD) return 1;
  if (distance >= maxD) return 0;
  const rolloff = Math.max(0, rolloffFactor);
  const inverse = minD / (minD + rolloff * (distance - minD));
  const cutoff = maxD > minD ? 1 - (distance - minD) / (maxD - minD) : 0;
  return clamp(inverse * cutoff, 0, 1);
}

/** Compute stereo pan in [-1,1] from the listener orientation. The source
 * direction is projected onto the listener's horizontal listening plane so
 * sources directly overhead/underneath do not jump hard left or right. */
export function computeSpatialPan(
  sourcePosition: [number, number, number],
  listener: AudioListenerState,
): number {
  const forward = listenerForward(listener.orientation);
  const up = normalize3(listener.up ?? [0, 1, 0], [0, 1, 0]);
  const right = normalize3(cross3(forward, up), [1, 0, 0]);
  const toSource: [number, number, number] = [
    sourcePosition[0] - listener.position[0],
    sourcePosition[1] - listener.position[1],
    sourcePosition[2] - listener.position[2],
  ];

  const x = dot3(toSource, right);
  const z = dot3(toSource, forward);
  const horizontalLength = Math.sqrt(x * x + z * z);
  if (horizontalLength <= 1e-8) return 0;
  return clamp(x / horizontalLength, -1, 1);
}

export function computeSpatialization(
  sourcePosition: [number, number, number],
  listener: AudioListenerState,
  minDistance: number,
  maxDistance: number,
  rolloffFactor: number,
): SpatializationResult {
  const dx = sourcePosition[0] - listener.position[0];
  const dy = sourcePosition[1] - listener.position[1];
  const dz = sourcePosition[2] - listener.position[2];
  const distance = Math.sqrt(dx * dx + dy * dy + dz * dz);
  return {
    distance,
    gain: computeDistanceAttenuation(distance, minDistance, maxDistance, rolloffFactor),
    pan: computeSpatialPan(sourcePosition, listener),
  };
}
