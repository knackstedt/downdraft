// desktop-integration.mjs — electron-builder-style protocol/file-association
// metadata → Linux desktop/MIME integration. Shared by package-desktop.mjs
// and its focused unit spec.

export function xmlEscape(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function asArray(v) {
  if (v === null || v === undefined) return [];
  return Array.isArray(v) ? v : [v];
}

export function validScheme(s) {
  return /^[a-z][a-z0-9+.-]*$/.test(s) ? s : null;
}

export function validExtension(s) {
  const ext = String(s ?? "").trim().toLowerCase().replace(/^\./, "");
  return /^[a-z0-9][a-z0-9_-]*$/.test(ext) ? ext : null;
}

export function validMimeType(s) {
  const mime = String(s ?? "").trim().toLowerCase();
  return /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(mime) ? mime : null;
}

/** electron-builder-style protocols/fileAssociations → Linux MIME metadata. */
export function linuxIntegration(build = {}) {
  const schemes = [];
  asArray(build.protocols).forEach((entry) => {
    const values = typeof entry === "string" ? [entry] : asArray(entry?.schemes);
    values.forEach((raw) => {
      const scheme = validScheme(String(raw ?? "").trim().toLowerCase());
      if (scheme && !schemes.includes(scheme)) schemes.push(scheme);
    });
  });

  const files = [];
  asArray(build.fileAssociations).forEach((assoc) => {
    asArray(assoc?.ext).forEach((raw) => {
      const ext = validExtension(raw);
      if (!ext) return;
      const mimeType = validMimeType(assoc.mimeType ?? `application/x-${ext.replace(/_/g, "-")}`);
      // Invalid explicit MIME metadata is dropped rather than emitted into a
      // desktop/MIME database where separators would change its meaning.
      if (!mimeType) return;
      // One extension can only resolve to one MIME type; the first
      // declaration wins and later duplicates are ignored.
      const existing = files.find((f) => f.ext === ext);
      if (!existing) {
        files.push({
          ext,
          mimeType,
          name: assoc.name ?? assoc.description ?? `${ext.toUpperCase()} document`,
        });
      }
    });
  });

  const mimeTypes = [
    ...schemes.map((s) => `x-scheme-handler/${s}`),
    ...files.map((f) => f.mimeType),
  ].filter((v, i, a) => a.indexOf(v) === i);
  return { schemes, files, mimeTypes };
}

/** shared-mime-info XML for private application/x-* types. Returns null when
 *  every association uses a system/otherwise-declared MIME type. */
export function mimePackageXml(files) {
  const custom = files.filter((f) => f.mimeType.startsWith("application/x-"));
  if (custom.length === 0) return null;
  const byType = new Map();
  custom.forEach((f) => {
    if (!byType.has(f.mimeType)) byType.set(f.mimeType, []);
    byType.get(f.mimeType).push(f);
  });
  let body = "";
  byType.forEach((entries, mimeType) => {
    body += `  <mime-type type="${xmlEscape(mimeType)}">\n`;
    body += `    <comment>${xmlEscape(entries[0].name)}</comment>\n`;
    entries.forEach((f) => {
      body += `    <glob pattern="*.${xmlEscape(f.ext)}"/>\n`;
    });
    body += `  </mime-type>\n`;
  });
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">\n` +
    body +
    `</mime-info>\n`);
}
