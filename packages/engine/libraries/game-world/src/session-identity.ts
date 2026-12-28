// ============================================================================
// identity.ts — stable per-install client identity for multiplayer sessions
//
// A random clientId is generated once and persisted via the host's save
// properties (slot "__net_identity"). It's what bans key on — display names
// are free-form and cosmetic. Falls back to a per-launch random id when no
// host save store exists (DOM dev hosts).
// ============================================================================

const SLOT = "__net_identity";
const KEY_CLIENT_ID = "clientId";
const KEY_NAME = "displayName";
const KEY_BANS = "bans";

interface HostPropsApi {
  setSaveProperties(slot: string, props: Record<string, unknown>): Promise<void>;
  getSaveProperties(slot: string): Promise<Record<string, unknown>>;
}

function hostProps(): HostPropsApi | null {
  const d = (globalThis as { downdraft?: HostPropsApi }).downdraft;
  if (d && typeof d.getSaveProperties === "function") return d;
  return null;
}

// In-memory fallback when the host has no save store.
const memStore = new Map<string, Record<string, unknown>>();

async function readProps(): Promise<Record<string, unknown>> {
  const api = hostProps();
  if (api) {
    try { return await api.getSaveProperties(SLOT) ?? {}; } catch { /* fall through */ }
  }
  return memStore.get(SLOT) ?? {};
}

async function writeProps(props: Record<string, unknown>): Promise<void> {
  const api = hostProps();
  if (api) {
    try { await api.setSaveProperties(SLOT, props); return; } catch { /* fall through */ }
  }
  memStore.set(SLOT, { ...props });
}

function randomId(): string {
  const bytes = new Uint8Array(16);
  (globalThis.crypto ?? (globalThis as { msCrypto?: Crypto }).msCrypto)!.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Stable client identity — generated once, persisted across launches. */
export async function getClientId(): Promise<string> {
  const props = await readProps();
  const id = props[KEY_CLIENT_ID];
  if (typeof id === "string" && id.length > 0) return id;
  const fresh = randomId();
  await writeProps({ ...props, [KEY_CLIENT_ID]: fresh });
  return fresh;
}

/** Saved display name (empty when never set — callers pick a default). */
export async function getDisplayName(): Promise<string> {
  const props = await readProps();
  const n = props[KEY_NAME];
  return typeof n === "string" ? n : "";
}

export async function setDisplayName(name: string): Promise<void> {
  const props = await readProps();
  await writeProps({ ...props, [KEY_NAME]: name });
}

/** Host-side persisted ban list (clientIds). */
export async function getBanList(): Promise<Set<string>> {
  const props = await readProps();
  const bans = props[KEY_BANS];
  return new Set(Array.isArray(bans) ? bans.filter((b): b is string => typeof b === "string") : []);
}

export async function addBan(clientId: string): Promise<void> {
  const props = await readProps();
  const bans = new Set(Array.isArray(props[KEY_BANS]) ? (props[KEY_BANS] as string[]) : []);
  bans.add(clientId);
  await writeProps({ ...props, [KEY_BANS]: [...bans] });
}

export async function removeBan(clientId: string): Promise<void> {
  const props = await readProps();
  const bans = new Set(Array.isArray(props[KEY_BANS]) ? (props[KEY_BANS] as string[]) : []);
  bans.delete(clientId);
  await writeProps({ ...props, [KEY_BANS]: [...bans] });
}
