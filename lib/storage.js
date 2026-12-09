/**
 * Constantes de audio en Firebase Storage.
 * Bucket por defecto del proyecto, creado el 16/11/2026 en us-east1 (Standard).
 * No es el legacy `appspot.com`: ese nunca se provisionó (ver EVIDENCIA-1.1 §1.2).
 */
export const STORAGE_BUCKET = "ventolera-cc6ba.firebasestorage.app";

export const AUDIO_PREFIX = "audio";

/** 25 MB: cubre un tema completo en mp3/m4a con margen. */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/** MIME permitidos → extensión del objeto. */
export const AUDIO_MIME_EXTENSIONS = {
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
};

/** Vida de la URL de subida (decisión §3.3 de la propuesta). */
export const UPLOAD_URL_TTL_MS = 10 * 60 * 1000;

/** Vida de la URL de reproducción (decisión §3.3 de la propuesta). */
export const READ_URL_TTL_MS = 60 * 60 * 1000;

export function isAllowedAudioMime(mimeType) {
  return Object.prototype.hasOwnProperty.call(
    AUDIO_MIME_EXTENSIONS,
    mimeType
  );
}

export function extensionForMime(mimeType) {
  return AUDIO_MIME_EXTENSIONS[mimeType] ?? null;
}

/** `audio/<slug>-<timestamp>.<ext>`: el timestamp permite reemplazar sin pisar. */
export function buildAudioPath(slug, mimeType) {
  const ext = extensionForMime(mimeType);
  return `${AUDIO_PREFIX}/${slug}-${Date.now()}.${ext}`;
}

/** El path que llega a `finalize` tiene que pertenecer al slug declarado. */
export function isAudioPathForSlug(storagePath, slug) {
  if (typeof storagePath !== "string") return false;
  const extensions = Object.values(AUDIO_MIME_EXTENSIONS).join("|");
  const pattern = new RegExp(
    `^${AUDIO_PREFIX}/${slug}-\\d{10,}\\.(${extensions})$`
  );
  return pattern.test(storagePath);
}

/* ===============================
   Partituras (Etapa 3)
=============================== */

/** Banda única de la V1 (decisión 2 del HANDOFF); el selector multibanda no es de esta etapa. */
export const BANDA_ID = "la-ventolera";

/** Prefijo canónico de los PDFs: se mueven una sola vez. */
export const PARTITURAS_PREFIX = `bandas/${BANDA_ID}/partituras`;

/** Temporales del alta firmada; nunca se sirven como descarga. */
export const PARTITURAS_TEMP_PREFIX = `${PARTITURAS_PREFIX}/.tmp`;

export const PDF_MIME = "application/pdf";

/** 25 MB: mismo límite que el audio (decisión D-3). */
export const MAX_PDF_BYTES = 25 * 1024 * 1024;

/** Descarga puntual, no streaming: 10 minutos. */
export const PARTITURA_READ_URL_TTL_MS = 10 * 60 * 1000;

/** Las 7 claves de `app/api/upload/route.js:12-20`. */
export const PARTITURA_INSTRUMENTOS = [
  "saxo-alto",
  "saxo-tenor",
  "saxo-bari",
  "trombon",
  "trompeta-01",
  "trompeta-02",
  "tuba",
];

const TEMA_SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** `bandas/la-ventolera/partituras/{instrumento}/{temaSlug}.pdf` */
export function buildPartituraPath(instrumento, temaSlug) {
  return `${PARTITURAS_PREFIX}/${instrumento}/${temaSlug}.pdf`;
}

/** `bandas/la-ventolera/partituras/.tmp/{uuid}.pdf` */
export function buildPartituraTempPath() {
  return `${PARTITURAS_TEMP_PREFIX}/${globalThis.crypto.randomUUID()}.pdf`;
}

/** Valida el path final exacto: sin `..`, espacios ni barras extra. */
export function isPartituraPathFor(storagePath, instrumento, temaSlug) {
  if (typeof storagePath !== "string") return false;
  if (!PARTITURA_INSTRUMENTOS.includes(instrumento)) return false;
  if (typeof temaSlug !== "string" || !TEMA_SLUG_PATTERN.test(temaSlug)) {
    return false;
  }
  return storagePath === buildPartituraPath(instrumento, temaSlug);
}

/** Valida el temporal del alta: prefijo `.tmp/` + UUID + `.pdf`. */
export function isPartituraTempPath(storagePath) {
  if (typeof storagePath !== "string") return false;
  const prefix = PARTITURAS_TEMP_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `^${prefix}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.pdf$`
  );
  return pattern.test(storagePath);
}
