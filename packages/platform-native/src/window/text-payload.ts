// ============================================================================
// text-payload.ts — TEXT_INPUT / IME_PREEDIT string decoding
//
// Native text payloads use the same fixed-record side-channel as drop paths:
// slot14 carries an id, bytes 0..31 retain a bounded compatibility preview,
// and dd_window_text_payload pulls exact UTF-8 bytes out-of-band.
// ============================================================================

export const TEXT_PAYLOAD_PULL_MAX_BYTES = 1024 * 1024;

export type TextPayloadPull = (id: number, out: unknown, maxLen: number) => number;

export function decodeInlineText(bytes: Uint8Array): string {
  let end = bytes.indexOf(0);
  if (end < 0) end = bytes.length;
  return new TextDecoder().decode(bytes.subarray(0, end));
}

/** Resolve exact UTF-8 text. The sized pull does not consume; the copying
 *  pull does. Missing/failed pulls fall back to the inline preview so older
 *  native libraries retain their previous short-text behavior. */
export function pullTextPayload(textId: number, inlineBytes: Uint8Array, pull?: TextPayloadPull): string {
  if (textId > 0 && pull) {
    try {
      const needed = pull(textId, null, 0);
      if (needed > 1 && needed <= TEXT_PAYLOAD_PULL_MAX_BYTES) {
        const buf = new Uint8Array(needed);
        const copied = pull(textId, buf, buf.length);
        if (copied === needed) {
          return new TextDecoder().decode(buf.subarray(0, needed - 1));
        }
      }
    } catch {
      // Older/incompatible artifact or already-consumed payload — inline preview remains.
    }
  }
  return decodeInlineText(inlineBytes);
}
