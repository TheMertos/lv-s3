import { detectMimeFromBuffer } from './upload-validation';

/** Fallback type S3 uses when nothing better is known. */
export const OCTET_STREAM = 'application/octet-stream';

/** Largest stored Content-Type / Content-Disposition / Cache-Control value (bytes). */
export const MAX_HEADER_VALUE_LENGTH = 512;

/**
 * Extension -> media type. Deliberately small and explicit: it only has to
 * cover what is served from object stores (documents, images, media, web
 * assets, archives, data). Anything else falls back to magic bytes or
 * application/octet-stream.
 */
const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  jpe: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  svg: 'image/svg+xml',
  svgz: 'image/svg+xml',
  heic: 'image/heic',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  html: 'text/html',
  htm: 'text/html',
  xhtml: 'application/xhtml+xml',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  json: 'application/json',
  map: 'application/json',
  jsonld: 'application/ld+json',
  xml: 'application/xml',
  xsl: 'application/xslt+xml',
  xslt: 'application/xslt+xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  ics: 'text/calendar',
  zip: 'application/zip',
  gz: 'application/gzip',
  tgz: 'application/gzip',
  tar: 'application/x-tar',
  bz2: 'application/x-bzip2',
  xz: 'application/x-xz',
  '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  rtf: 'application/rtf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  wasm: 'application/wasm',
  sig: 'application/pgp-signature',
  asc: 'application/pgp-signature',
  sha256: 'text/plain',
  sha512: 'text/plain',
};

/** Types browsers send / tools default to when the caller did not really choose one. */
const GENERIC_TYPES = new Set([
  OCTET_STREAM,
  'binary/octet-stream',
  'application/x-www-form-urlencoded',
]);

/** token "/" token, optionally followed by ; parameters (RFC 9110 media-type). */
const MEDIA_TYPE_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:\s*;\s*[a-z0-9!#$&^_.+-]+=(?:"[\x20\x21\x23-\x7e]*"|[a-z0-9!#$&^_.+\-:]+))*$/i;

/**
 * Validates and canonicalises a client-supplied Content-Type.
 * @param raw - Header or multipart part value.
 * @returns Lower-cased media type with parameters, or undefined when absent or malformed.
 */
export function normalizeContentType(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value || value.length > MAX_HEADER_VALUE_LENGTH) return undefined;
  if (!/^[\x20-\x7e]+$/.test(value)) return undefined;
  if (!MEDIA_TYPE_RE.test(value)) return undefined;
  return value.toLowerCase();
}

/** @returns The bare "type/subtype" of a media type string, lower-cased. */
export function bareMediaType(contentType: string): string {
  return (contentType.split(';')[0] ?? '').trim().toLowerCase();
}

/** @returns true when the type says "unspecified binary" and must not beat extension/magic detection. */
export function isGenericContentType(contentType: string | undefined): boolean {
  return !contentType || GENERIC_TYPES.has(bareMediaType(contentType));
}

/**
 * Looks a media type up from the last extension of an object key.
 * @param key - Object key (path-like).
 */
export function contentTypeFromKey(key: string): string | undefined {
  const base = key.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return EXTENSION_TYPES[base.slice(dot + 1).toLowerCase()];
}

/**
 * Detects a media type from the first bytes of an object. Uses the same
 * signatures as upload validation plus a few that matter for serving.
 * @param prefix - Leading bytes (a few KiB are enough).
 */
export function contentTypeFromBytes(prefix: Buffer): string | undefined {
  if (!prefix.length) return undefined;
  const detected = detectMimeFromBuffer(prefix);
  if (detected && detected.mime !== OCTET_STREAM) {
    // Executables are rejected at upload; never advertise them as something renderable.
    return detected.mime;
  }
  return undefined;
}

/**
 * Picks the best media type to STORE at write time (never returns a generic type).
 * Order: valid specific client type, extension, magic bytes.
 * @param client - Content-Type the client sent (header or multipart part).
 * @param key - Object key.
 * @param prefix - Leading bytes when already in memory.
 */
export function chooseStoredContentType(
  client: unknown,
  key: string,
  prefix?: Buffer,
): string | undefined {
  const normalized = normalizeContentType(client);
  if (normalized && !isGenericContentType(normalized)) return normalized;
  return (
    contentTypeFromKey(key) ??
    (prefix ? contentTypeFromBytes(prefix) : undefined)
  );
}

/**
 * Types a browser may execute script from when opened on the S3 origin.
 * Rule: these are never rendered inline from the object endpoint.
 */
export function isActiveContentType(contentType: string): boolean {
  const t = bareMediaType(contentType);
  return (
    t === 'text/html' ||
    t === 'application/xhtml+xml' ||
    t === 'image/svg+xml' ||
    t === 'text/xml' ||
    t === 'application/xml' ||
    t.endsWith('+xml') ||
    t === 'text/xsl' ||
    t === 'application/xslt+xml' ||
    t === 'text/javascript' ||
    t === 'application/javascript' ||
    t === 'application/ecmascript' ||
    t === 'text/ecmascript' ||
    t === 'application/x-javascript' ||
    t === 'text/css' ||
    t === 'application/wasm' ||
    t === 'text/cache-manifest' ||
    t === 'application/hta' ||
    t === 'application/x-shockwave-flash' ||
    t === 'multipart/x-mixed-replace' ||
    t === 'text/x-scriptlet'
  );
}

/** Types that are safe and useful to show in the browser by default. */
export function isInlineSafeContentType(contentType: string): boolean {
  const t = bareMediaType(contentType);
  if (isActiveContentType(t)) return false;
  return (
    t === 'application/pdf' ||
    t === 'text/plain' ||
    t === 'application/json' ||
    t.startsWith('image/') ||
    t.startsWith('audio/') ||
    t.startsWith('video/')
  );
}

/** Appends charset=utf-8 to textual types that carry none. */
export function withDefaultCharset(contentType: string): string {
  const t = bareMediaType(contentType);
  if (/;\s*charset=/i.test(contentType)) return contentType;
  if (t.startsWith('text/') || t === 'application/json') {
    return `${contentType}; charset=utf-8`;
  }
  return contentType;
}

/**
 * Validates a stored/override Content-Disposition value.
 * @returns The trimmed value or undefined if absent or unsafe (CR/LF, control chars, too long, wrong type).
 */
export function normalizeContentDisposition(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value || value.length > MAX_HEADER_VALUE_LENGTH) return undefined;
  if (!/^[\x20-\x7e]+$/.test(value)) return undefined;
  if (!/^(inline|attachment)\s*(;|$)/i.test(value)) return undefined;
  return value;
}

/** @returns the disposition type ("inline" | "attachment") of a valid value. */
export function dispositionType(value: string): 'inline' | 'attachment' {
  return /^attachment/i.test(value) ? 'attachment' : 'inline';
}

/** Validates a Cache-Control value (printable ASCII, bounded). */
export function normalizeCacheControl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value || value.length > MAX_HEADER_VALUE_LENGTH) return undefined;
  if (!/^[\x20-\x7e]+$/.test(value)) return undefined;
  return value;
}

/**
 * Builds `inline; filename=...` with an ASCII fallback and RFC 5987 name.
 * @param disposition - 'inline' or 'attachment'.
 * @param key - Object key; the last segment becomes the file name.
 */
export function dispositionWithFilename(
  disposition: 'inline' | 'attachment',
  key: string,
): string {
  const base = key.split('/').pop() || 'download';
  const ascii = base.replace(/[^\w.\-()+@ ]/g, '_').slice(0, 200) || 'download';
  const encoded = encodeURIComponent(base.slice(0, 200)).replace(
    /['()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `${disposition}; filename="${ascii.replace(/"/g, '_')}"; filename*=UTF-8''${encoded}`;
}
