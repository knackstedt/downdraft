// ============================================================================
// drop-payload.ts — DROP_FILE string decoding
//
// The native event record is fixed at 64 bytes. Drop paths therefore carry a
// payload id in slot 14 plus a short legacy inline preview; the full raw
// path bytes are pulled out-of-band with dd_window_drop_path. This module is deliberately
// pure so the sizing/pull/fallback behavior is unit-testable without a window.
// ============================================================================

/** Upper bound for an out-of-band path allocation. Real OS path limits are
 *  far below this; the cap only prevents a corrupt/mismatched payload length
 *  from turning one event into an unbounded allocation. */
export const DROP_PATH_PULL_MAX_BYTES = 1024 * 1024;

export type DropPathPull = (id: number, out: unknown, maxLen: number) => number;

/** Decode the legacy inline preview up to its first NUL. */
export function decodeInlineDropPath(bytes: Uint8Array): string {
  let end = bytes.indexOf(0);
  if (end < 0) end = bytes.length;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

export interface DropPayload {
  /** UTF-8 display/opening form. Invalid Unix filename bytes decode to
   *  U+FFFD here; use pathBytes when exact host filesystem access matters. */
  path: string;
  /** Exact raw path bytes from the native side when the out-of-band pull
   *  succeeded (Unix-exact; UTF-8 on Unicode-path platforms). Undefined for
   *  the legacy inline fallback because it may be truncated/lossy. */
  pathBytes?: Uint8Array;
}

/** Resolve a DROP_FILE path. The sized pull does not consume; the copying pull
 *  does. Any missing/failed pull falls back to the inline preview so older
 *  native libraries still deliver short paths exactly as before. */
export function pullDropPayload(dropId: number, inlineBytes: Uint8Array, pull?: DropPathPull): DropPayload {
  if (dropId > 0 && pull) {
    try {
      const needed = pull(dropId, null, 0);
      if (needed > 1 && needed <= DROP_PATH_PULL_MAX_BYTES) {
        const buf = new Uint8Array(needed);
        const copied = pull(dropId, buf, buf.length);
        if (copied === needed) {
          const pathBytes = buf.slice(0, needed - 1);
          return { path: new TextDecoder().decode(pathBytes), pathBytes };
        }
      }
    } catch {
      // Old/incompatible native artifact or a revoked payload — the preview
      // still carries short paths for compatibility.
    }
  }
  return { path: decodeInlineDropPath(inlineBytes) };
}

/** String-only convenience for legacy consumers/tests. */
export function pullDropPath(dropId: number, inlineBytes: Uint8Array, pull?: DropPathPull): string {
  return pullDropPayload(dropId, inlineBytes, pull).path;
}
