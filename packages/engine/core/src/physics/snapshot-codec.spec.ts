import { describe, expect, it } from "bun:test";
import { RealmTier } from "./interface";
import { decodeCoordinatedSnapshot, encodeCoordinatedSnapshot } from "./snapshot-codec";

describe("physics snapshot codec", () => {
  it("round-trips coordinated binary snapshots", () => {
    const near = new Uint8Array([1, 2, 3, 4]);
    const mid = new Uint8Array([5, 6]);
    const far = new Uint8Array([]);
    const encoded = encodeCoordinatedSnapshot({
      tick: 42,
      manager: { version: 1, bodies: [] },
      realms: [
        { tier: RealmTier.Near, data: near },
        { tier: RealmTier.Mid, data: mid },
        { tier: RealmTier.Far, data: far },
      ],
    });

    const decoded = decodeCoordinatedSnapshot(encoded);
    expect(decoded.tick).toBe(42);
    expect(decoded.manager).toEqual({ version: 1, bodies: [] });
    expect(decoded.realms.map((realm) => realm.tier)).toEqual([RealmTier.Near, RealmTier.Mid, RealmTier.Far]);
    expect([...decoded.realms[0].data]).toEqual([...near]);
    expect([...decoded.realms[1].data]).toEqual([...mid]);
    expect(decoded.realms[2].data.byteLength).toBe(0);
  });

  it("rejects malformed snapshots", () => {
    expect(() => decodeCoordinatedSnapshot(new Uint8Array(0))).toThrow("too short");
    expect(() => decodeCoordinatedSnapshot(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 0]))).toThrow("bad magic");
  });
});
