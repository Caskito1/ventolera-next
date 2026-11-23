// scripts/manifest.js
//
// Parser y resolución del manifiesto de repertorio (`docs/operacion/repertorio-activo.md`
// en el repo padre). Sin dependencias nuevas.
//
// El manifiesto tiene dos tablas editables a mano (`## Repertorio activo` y
// `## Mantenimiento (fuera del repertorio)`) y un bloque generado entre
// `<!-- estado:inicio -->` y `<!-- estado:fin -->` que los scripts reescriben.
//
// Se exporta lo compartido por `uploadAudio.js` y `audioStatus.js`: parseo,
// matching archivo ↔ tema, estados derivados y el bloque de estado.
import { readFileSync, readdirSync, statSync } from "fs";
import path from "path";
import { slugify, isSlug } from "../lib/slug.js";

export const ESTADO_START = "<!-- estado:inicio -->";
export const ESTADO_END = "<!-- estado:fin -->";

export const TIPOS = ["disco", "ensayo", "midi"];

/** Formatos aceptados por la carga (mismo contrato que la UI). */
export const AUDIO_EXTENSIONS = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
};

/**
 * Parsea la parte editable del manifiesto.
 * Devuelve `{ rows, activo, mantenimiento, errors, filePath }`.
 * `errors` son de formato: cualquier error bloquea `--apply`.
 */
export function parseManifest(filePath) {
  const text = readFileSync(filePath, "utf-8");
  const lines = text.split(/\r?\n/);

  const rows = [];
  const errors = [];
  const seenSlugs = new Map();
  let scope = null;
  let inBlock = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();

    if (line === ESTADO_START) {
      inBlock = true;
      continue;
    }
    if (line === ESTADO_END) {
      inBlock = false;
      continue;
    }
    if (inBlock) continue;

    if (line.startsWith("#")) {
      const heading = line.replace(/^#+\s*/, "");
      if (/^repertorio activo/i.test(heading)) scope = "activo";
      else if (/^(mantenimiento|fuera del repertorio)/i.test(heading)) scope = "mantenimiento";
      else scope = null;
      continue;
    }

    if (!line.startsWith("|")) continue;
    if (!scope) continue;

    if (!line.endsWith("|")) {
      errors.push({ line: i + 1, message: "la fila no termina en `|`", raw: line });
      continue;
    }

    const cells = line.slice(1, -1).split("|").map((cell) => cell.trim());
    if (cells.length !== 4) {
      errors.push({
        line: i + 1,
        message: `se esperaban 4 celdas y hay ${cells.length}`,
        raw: line,
      });
      continue;
    }

    const [tema, tipoRaw, archivo, nota] = cells;
    if (/^tema$/i.test(tema)) continue; // encabezado de la tabla
    if (cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue; // separador

    if (!tema) {
      errors.push({ line: i + 1, message: "fila sin `Tema`", raw: line });
      continue;
    }

    const slug = slugify(tema);
    if (!isSlug(slug)) {
      errors.push({ line: i + 1, message: `el tema no genera un slug válido (${slug})`, raw: line });
      continue;
    }

    const tipo = tipoRaw.toLowerCase();
    if (tipo && !TIPOS.includes(tipo)) {
      errors.push({
        line: i + 1,
        message: `tipo inválido \`${tipoRaw}\` (válidos: ${TIPOS.join(", ")})`,
        raw: line,
      });
      continue;
    }

    if (seenSlugs.has(slug)) {
      errors.push({
        line: i + 1,
        message: `\`${tema}\` está repetido (ya aparece en la línea ${seenSlugs.get(slug)})`,
        raw: line,
      });
      continue;
    }
    seenSlugs.set(slug, i + 1);

    rows.push({
      line: i + 1,
      scope,
      tema,
      slug,
      tipo,
      archivo,
      nota,
    });
  }

  return {
    filePath,
    rows,
    activo: rows.filter((row) => row.scope === "activo"),
    mantenimiento: rows.filter((row) => row.scope === "mantenimiento"),
    errors,
  };
}

/** Lista recursiva de archivos de la carpeta, con slug y tamaño. */
export function listLocalFiles(dir) {
  const found = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const ext = path.extname(entry.name).toLowerCase();
      found.push({
        file: full,
        name: entry.name,
        ext,
        supported: Object.prototype.hasOwnProperty.call(AUDIO_EXTENSIONS, ext),
        sizeBytes: statSync(full).size,
        slug: slugify(path.basename(entry.name, ext)),
      });
    }
  };
  walk(dir);
  return found;
}

/**
 * Asigna a cada fila su archivo local.
 * - `Archivo` con valor: se usa tal cual (relativo a `dir`), aunque no sea audio.
 * - `Archivo` vacío: el único archivo cuyo slug coincide.
 * Marca `ambiguous`, `missingFile` y los errores de archivo declarado.
 * Devuelve también los archivos de audio que no corresponden a ninguna fila.
 */
export function resolveFiles(dir, rows) {
  const files = listLocalFiles(dir);
  const audioFiles = files.filter((file) => file.supported);

  const bySlug = new Map();
  for (const file of audioFiles) {
    if (!bySlug.has(file.slug)) bySlug.set(file.slug, []);
    bySlug.get(file.slug).push(file);
  }

  const assigned = new Set();

  for (const row of rows) {
    if (row.archivo) {
      const full = path.resolve(dir, row.archivo);
      let stats = null;
      try {
        stats = statSync(full);
      } catch {
        stats = null;
      }
      if (!stats || !stats.isFile()) {
        row.missingFile = `no existe \`${row.archivo}\` en la carpeta`;
        continue;
      }
      const ext = path.extname(full).toLowerCase();
      row.file = {
        file: full,
        name: path.basename(full),
        ext,
        supported: Object.prototype.hasOwnProperty.call(AUDIO_EXTENSIONS, ext),
        sizeBytes: stats.size,
        slug: slugify(path.basename(full, ext)),
      };
      assigned.add(full);
      continue;
    }

    const matches = bySlug.get(row.slug) ?? [];
    if (matches.length === 1) {
      row.file = matches[0];
      assigned.add(matches[0].file);
    } else if (matches.length > 1) {
      row.ambiguous = matches.map((file) => file.name);
      assigned.add(matches[0].file);
    } else {
      row.file = null;
    }
  }

  const extra = audioFiles.filter((file) => !assigned.has(file.file));
  return { files: audioFiles, extra };
}

/**
 * Estado derivado de una fila. Precedencia:
 * sin tema → doc sin objeto → cargado (sin metadatos) → recargar → cargado → pendiente.
 * `ambiguo` y `sin tipo` (con archivo) son errores de la fila.
 */
export function deriveState(row, temas, objects) {
  if (row.missingFile) return "sin archivo";
  if (!temas.has(row.slug)) return "sin tema";
  if (row.ambiguous) return "ambiguo";
  if (row.file && !row.tipo) return "sin tipo";

  const audio = temas.get(row.slug)?.audio ?? null;
  const storagePath = audio?.storagePath ?? null;
  const object = storagePath ? objects.get(storagePath) ?? null : null;

  if (storagePath && !object) return "doc sin objeto";
  if (!audio) return "pendiente";

  if (!audio.tipo || !audio.originalName) return "cargado (sin metadatos)";

  const sameTipo = audio.tipo === row.tipo;
  const sameName = Boolean(row.file) && audio.originalName === row.file.name;
  const sameSize = row.file
    ? Number(audio.sizeBytes) === row.file.sizeBytes
    : true;

  if (!sameTipo || (row.file && !sameName) || !sameSize) return "recargar";
  return "cargado";
}

/** Estados que `--apply` sube. */
export const UPLOADABLE_STATES = [
  "pendiente",
  "recargar",
  "cargado (sin metadatos)",
];

/** Estados que bloquean `--apply`. */
export const BLOCKING_STATES = ["sin tema", "ambiguo", "sin tipo", "sin archivo"];

const pad = (value) => String(value).padStart(2, "0");

export function formatLocalTimestamp(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate()
  )} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function formatMb(bytes) {
  return bytes ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : "—";
}

export function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().slice(0, 10);
}

/** Filas con su estado derivado. */
export function evaluateRows(rows, temas, objects) {
  return rows.map((row) => ({ ...row, state: deriveState(row, temas, objects) }));
}

/**
 * Bloque de estado (contenido entre los marcadores). Única implementación:
 * la usan `audio:status --manifest` y el cierre de `audio:upload --manifest`.
 * Recibe las filas ya evaluadas (`evaluateRows`).
 */
export function buildEstadoBlock({ rows, temas, extra, generatedAt = new Date() }) {
  const enriched = rows;
  const activoRows = enriched.filter((row) => row.scope === "activo");
  const mantenimientoRows = enriched.filter((row) => row.scope === "mantenimiento");

  const count = (state) => activoRows.filter((row) => row.state === state).length;
  const cargados = count("cargado");

  const enTablas = new Set(rows.map((row) => row.slug));
  const fuera = [...temas.entries()]
    .filter(([slug, tema]) => !enTablas.has(slug) && tema?.audio?.storagePath)
    .sort((a, b) => String(a[1].tema ?? a[0]).localeCompare(String(b[1].tema ?? b[0]), "es"));

  const tableRow = (row) => {
    const audio = temas.get(row.slug)?.audio ?? null;
    return `| ${row.tema} | ${row.tipo || "—"} | ${row.state} | ${formatDate(
      audio?.uploadedAt
    )} | ${formatMb(audio?.sizeBytes)} | ${row.file ? row.file.name : "—"} |`;
  };

  const lines = [];
  lines.push("_(generado; no editar a mano)_");
  lines.push("");
  lines.push(`Generado: ${formatLocalTimestamp(generatedAt)} (hora local)`);
  lines.push("");
  lines.push(
    `**Repertorio activo:** ${activoRows.length} · cargados: ${cargados} · sin metadatos: ${count(
      "cargado (sin metadatos)"
    )} · pendientes: ${count("pendiente")} · recargar: ${count(
      "recargar"
    )} · sin tema: ${count("sin tema")}`
  );

  const problemas = enriched.filter(
    (row) =>
      !["cargado", "pendiente", "cargado (sin metadatos)", "recargar"].includes(row.state)
  );
  if (problemas.length > 0) {
    lines.push(
      `**A revisar:** ${problemas
        .map((row) => `${row.tema} (${row.state})`)
        .join(" · ")}`
    );
  }

  lines.push("");
  lines.push("| Tema | Tipo | Estado | Subido | Tamaño | Archivo local |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const row of activoRows) lines.push(tableRow(row));

  lines.push("");
  lines.push("### Fuera del repertorio");
  lines.push("");
  lines.push("| Tema | Tipo | Estado | Subido | Tamaño | Archivo local |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const row of mantenimientoRows) lines.push(tableRow(row));

  lines.push("");
  lines.push("### Fuera del repertorio con audio");
  lines.push("");
  if (fuera.length === 0) {
    lines.push("_(ninguno)_");
  } else {
    lines.push("| Tema | Storage | Subido |");
    lines.push("| --- | --- | --- |");
    for (const [slug, tema] of fuera) {
      lines.push(
        `| ${tema.tema ?? slug} | ${tema.audio.storagePath} | ${formatDate(
          tema.audio.uploadedAt
        )} |`
      );
    }
  }

  lines.push("");
  lines.push("### Archivos sin fila");
  lines.push("");
  if (!extra || extra.length === 0) {
    lines.push("_(ninguno)_");
  } else {
    lines.push("| Archivo | Slug |");
    lines.push("| --- | --- |");
    for (const file of extra) lines.push(`| ${file.name} | ${file.slug} |`);
  }

  return lines.join("\n");
}

/**
 * Reemplaza solo el bloque generado. Devuelve el texto completo nuevo.
 * Si faltan los marcadores, lanza un error (no escribe nada).
 */
export function replaceEstadoBlock(text, block) {
  const start = text.indexOf(ESTADO_START);
  const end = text.indexOf(ESTADO_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(
      `No encontré los marcadores ${ESTADO_START} / ${ESTADO_END} en el manifiesto.`
    );
  }
  const before = text.slice(0, start + ESTADO_START.length);
  const after = text.slice(end);
  return `${before}\n${block}\n${after}`;
}
