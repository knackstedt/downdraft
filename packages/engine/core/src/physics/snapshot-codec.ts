import type { RealmTier } from "./interface";

export interface CoordinatedRealmPayload {
  tier: RealmTier;
  data: Uint8Array;
}

export interface CoordinatedSnapshotContents {
  tick: number;
  manager: unknown;
  realms: CoordinatedRealmPayload[];
}

const MAGIC = new Uint8Array([0x44, 0x44, 0x50, 0x48, 0x59, 0x53, 0x30, 0x31]);
const VERSION = 1;

function writeAscii(target: Uint8Array, offset: number, source: Uint8Array): void {
  target.set(source, offset);
}

export function encodeCoordinatedSnapshot(contents: CoordinatedSnapshotContents): Uint8Array {
  const header = new TextEncoder().encode(JSON.stringify({
    version: VERSION,
    tick: contents.tick,
    manager: contents.manager,
    realms: contents.realms.map((realm) => ({ tier: realm.tier, length: realm.data.byteLength })),
  }));
  const payloadLength = contents.realms.reduce((sum, realm) => sum + realm.data.byteLength, 0);
  const out = new Uint8Array(MAGIC.byteLength + 4 + header.byteLength + payloadLength);
  writeAscii(out, 0, MAGIC);
  new DataView(out.buffer).setUint32(MAGIC.byteLength, header.byteLength, true);
  out.set(header, MAGIC.byteLength + 4);
  let offset = MAGIC.byteLength + 4 + header.byteLength;
  contents.realms.forEach((realm) => {
    out.set(realm.data, offset);
    offset += realm.data.byteLength;
  });
  return out;
}

export function decodeCoordinatedSnapshot(data: Uint8Array): CoordinatedSnapshotContents {
  if (data.byteLength < MAGIC.byteLength + 4) {
    throw new Error("Invalid physics snapshot: too short");
  }
  for (let i = 0; i < MAGIC.byteLength; i++) {
    if (data[i] !== MAGIC[i]) throw new Error("Invalid physics snapshot: bad magic");
  }
  const headerLength = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(MAGIC.byteLength, true);
  const headerStart = MAGIC.byteLength + 4;
  const headerEnd = headerStart + headerLength;
  if (headerEnd > data.byteLength) {
    throw new Error("Invalid physics snapshot: truncated header");
  }

  let header: {
    version?: number;
    tick?: number;
    manager?: unknown;
    realms?: Array<{ tier: RealmTier; length: number }>;
  };
  try {
    header = JSON.parse(new TextDecoder().decode(data.subarray(headerStart, headerEnd))) as typeof header;
  } catch (error) {
    throw new Error(`Invalid physics snapshot: malformed header (${error instanceof Error ? error.message : String(error)})`);
  }
  if (header.version !== VERSION) {
    throw new Error(`Unsupported physics snapshot version: ${header.version ?? "missing"}`);
  }
  if (typeof header.tick !== "number" || !Array.isArray(header.realms)) {
    throw new Error("Invalid physics snapshot: missing tick or realm table");
  }

  let offset = headerEnd;
  const realms = header.realms.map((entry) => {
    if (typeof entry.length !== "number" || entry.length < 0 || offset + entry.length > data.byteLength) {
      throw new Error("Invalid physics snapshot: truncated realm payload");
    }
    const payload = data.slice(offset, offset + entry.length);
    offset += entry.length;
    return { tier: entry.tier, data: payload };
  });
  if (offset !== data.byteLength) {
    throw new Error("Invalid physics snapshot: trailing bytes");
  }
  return { tick: header.tick, manager: header.manager, realms };
}
