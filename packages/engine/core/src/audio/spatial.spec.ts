import { computeDistanceAttenuation, computeSpatialization, computeSpatialPan, listenerForward } from "./spatial";
import type { AudioListenerState } from "./interface";

function listener(overrides?: Partial<AudioListenerState>): AudioListenerState {
  return {
    position: [0, 0, 0],
    orientation: [0, 0, 0, 1],
    up: [0, 1, 0],
    ...overrides,
  };
}

describe("audio spatialization", () => {
  it("keeps full gain inside minDistance", () => {
    expect(computeDistanceAttenuation(0, 1, 100, 1)).toBe(1);
    expect(computeDistanceAttenuation(1, 1, 100, 1)).toBe(1);
  });

  it("fades to silence at maxDistance", () => {
    expect(computeDistanceAttenuation(100, 1, 100, 1)).toBe(0);
    expect(computeDistanceAttenuation(150, 1, 100, 1)).toBe(0);
  });

  it("attenuates more with distance and rolloff", () => {
    const near = computeDistanceAttenuation(10, 1, 100, 1);
    const far = computeDistanceAttenuation(50, 1, 100, 1);
    const steep = computeDistanceAttenuation(10, 1, 100, 2);
    expect(near).toBeGreaterThan(far);
    expect(steep).toBeLessThan(near);
  });

  it("uses identity quaternion orientation as forward -Z", () => {
    expect(listenerForward([0, 0, 0, 1])).toEqual([0, 0, -1]);
  });

  it("pans sources to the correct stereo side", () => {
    expect(computeSpatialPan([10, 0, 0], listener())).toBeCloseTo(1);
    expect(computeSpatialPan([-10, 0, 0], listener())).toBeCloseTo(-1);
    expect(computeSpatialPan([0, 0, -10], listener())).toBeCloseTo(0);
  });

  it("supports three-component forward orientations", () => {
    expect(computeSpatialPan([0, 0, 10], listener({ orientation: [1, 0, 0] }))).toBeCloseTo(1);
  });

  it("combines distance gain and pan", () => {
    const result = computeSpatialization([10, 0, 0], listener(), 1, 100, 1);
    expect(result.distance).toBe(10);
    expect(result.pan).toBeCloseTo(1);
    expect(result.gain).toBeGreaterThan(0);
    expect(result.gain).toBeLessThan(1);
  });
});
