// scripts/audioStatus.js
//
// Estado del audio por tema. Read-only sobre Firestore y Storage: no escribe
// en la base ni en el bucket. Cruza tres fuentes:
//   1. Firestore `temas` (qué temas existen y cuáles tienen `audio`).
//   2. Storage `audio/` (qué objetos hay realmente y si el doc los referencia).
//   3. Opcional: una carpeta local con los mp3/m4a pendientes de subir.
//
// Uso:
//   npm run audio:status                          (solo Firestore + Storage)
//   npm run audio:status -- --dir "D:\mp3"        (agrega la carpeta local)
//   npm run audio:status -- --out docs/x.md       (cambia el destino)
//   npm run audio:status -- --manifest --dir "D:\mp3"
//        Recalcula y reescribe SOLO el bloque generado del manifiesto
//        (`docs/operacion/repertorio-activo.md` del repo padre).
//
import admin from "firebase-admin";
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { STORAGE_BUCKET } from "../lib/storage.js";
import {
  ESTADO_START,
  ESTADO_END,
  parseManifest,
  resolveFiles,
  evaluateRows,
  buildEstadoBlock,
  replaceEstadoBlock,
} from "./manifest.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // VentoleraApp/
const PARENT = path.resolve(APP, ".."); // opencode-VentoleraApp/
const DEFAULT_MANIFEST = path.join(PARENT, "docs", "operacion", "repertorio-activo.md");
const DEFAULT_OUT = path.join(PARENT, "docs", "operacion", "estado-audio.md");

function parseArgs(argv) {
  const args = { dir: null, out: DEFAULT_OUT, manifest: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir") args.dir = argv[(i += 1)] ?? null;
    else if (arg === "--out") args.out = argv[(i += 1)] ?? args.out;
    else if (arg === "--manifest") args.manifest = DEFAULT_MANIFEST;
    else if (arg.startsWith("--manifest=")) {
      args.manifest = path.resolve(argv[i].slice("--manifest=".length));
    }
  }
  return args;
}

const formatMb = (bytes) =>
  bytes ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : "—";

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().slice(0, 10);
}

async function loadFirestore() {
  const db = admin.firestore();
  const temasSnap = await db.collection("temas").get();
  const temas = new Map(
    temasSnap.docs.map((doc) => [doc.id, doc.data() ?? {}])
  );
  return temas;
}

async function loadObjects() {
  const bucket = admin.storage().bucket(STORAGE_BUCKET);
  const [files] = await bucket.getFiles({ prefix: "audio/" });
  const objects = new Map();
  for (const file of files) {
    const [metadata] = await file.getMetadata();
    objects.set(file.name, {
      sizeBytes: Number(metadata?.size) || 0,
      updated: metadata?.updated ?? null,
    });
  }
  return objects;
}

async function runManifestMode({ dir, manifest }) {
  const temas = await loadFirestore();
  const objects = await loadObjects();

  const parsed = parseManifest(manifest);
  if (parsed.errors.length > 0) {
    for (const error of parsed.errors) {
      console.error(`manifiesto ${parsed.filePath}:${error.line} — ${error.message}`);
    }
    process.exit(1);
  }

  let extra = [];
  if (dir) {
    ({ extra } = resolveFiles(dir, parsed.rows));
  }

  const evaluated = evaluateRows(parsed.rows, temas, objects);
  const block = buildEstadoBlock({
    rows: evaluated,
    temas,
    extra,
  });

  const text = readFileSync(parsed.filePath, "utf-8");
  const updated = replaceEstadoBlock(text, block);
  writeFileSync(parsed.filePath, updated, "utf-8");

  const count = (state) =>
    evaluated.filter((row) => row.scope === "activo" && row.state === state).length;
  const activo = parsed.activo.length;
  const otros =
    activo -
    count("cargado") -
    count("cargado (sin metadatos)") -
    count("pendiente") -
    count("recargar") -
    count("sin tema");

  console.log(
    `Manifiesto: ${parsed.filePath} · activos: ${activo} · mantenimiento: ${parsed.mantenimiento.length}`
  );
  console.log(`Bloque ${ESTADO_START} … ${ESTADO_END} actualizado.`);
  console.log(
    `Repertorio: cargados ${count("cargado")} · sin metadatos ${count(
      "cargado (sin metadatos)"
    )} · pendientes ${count("pendiente")} · recargar ${count("recargar")} · sin tema ${count(
      "sin tema"
    )} · otros ${otros}`
  );
  if (dir) console.log(`Carpeta local: ${dir} · archivos sin fila: ${extra.length}`);
}

async function runReportMode({ dir, out }) {
  const temas = await loadFirestore();
  // 2. Storage
  const objects = await loadObjects();

  const temaRows = [...temas.entries()].map(([slug, data]) => ({
    slug,
    tema: data.tema ?? slug,
    disco: data.disco ?? "",
    audio: data.audio ?? null,
  }));

  const referenced = new Set(
    temaRows.map((tema) => tema.audio?.storagePath).filter(Boolean)
  );

  // 3. Carpeta local (opcional)
  let local = null;
  if (dir) {
    local = resolveFiles(dir, []);
  }
  const localFiles = local ? local.files : [];
  const localBySlug = new Map();
  const duplicates = [];
  for (const item of localFiles) {
    if (!item.supported) continue;
    if (localBySlug.has(item.slug)) duplicates.push(item);
    localBySlug.set(item.slug, item);
  }

  const rows = temaRows
    .map((tema) => {
      const storagePath = tema.audio?.storagePath ?? null;
      const object = storagePath ? objects.get(storagePath) ?? null : null;
      const localFile = localBySlug.get(tema.slug) ?? null;

      let state;
      if (storagePath && object) state = "con audio";
      else if (storagePath) state = "**doc sin objeto**";
      else if (localFile) state = "**falta subir**";
      else state = "sin audio";

      return { ...tema, storagePath, object, localFile, state };
    })
    .sort((a, b) => a.tema.localeCompare(b.tema, "es"));

  const orphans = [...objects.entries()].filter(
    ([name]) => !referenced.has(name)
  );

  const unmatched = localFiles.filter(
    (item) => item.supported && !temas.has(item.slug)
  );
  const unsupported = localFiles.filter((item) => !item.supported);

  const conAudio = rows.filter((row) => row.state === "con audio").length;
  const faltaSubir = rows.filter((row) => row.state === "falta subir").length;
  const sinAudio = rows.filter((row) => row.state === "sin audio").length;
  const docSinObjeto = rows.filter((row) => row.state === "**doc sin objeto**")
    .length;

  // 4. Reporte
  const lines = [];
  lines.push("# Estado del audio por tema");
  lines.push("");
  lines.push(
    `Generado: ${new Date().toISOString()} · Fuente: Firestore \`temas\` + Storage \`audio/\`${
      dir ? ` + carpeta local \`${dir}\`` : ""
    }`
  );
  lines.push("");
  lines.push("## Resumen");
  lines.push("");
  lines.push(`- Temas: **${rows.length}** · con audio: **${conAudio}** · sin audio: **${sinAudio}** · falta subir: **${faltaSubir}** · doc sin objeto: **${docSinObjeto}**`);
  lines.push(`- Objetos en Storage: **${objects.size}** · huérfanos: **${orphans.length}**`);
  if (local) {
    lines.push(
      `- Archivos locales: **${localFiles.length}** · pendientes de subir: **${faltaSubir}** · sin tema: **${unmatched.length}** · formato no soportado: **${unsupported.length}**`
    );
  }
  lines.push("");
  lines.push("## Temas");
  lines.push("");
  lines.push("| Tema | Estado | Storage | Tamaño | Subido | Archivo local |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const row of rows) {
    lines.push(
      `| ${row.tema} | ${row.state} | ${row.storagePath ?? "—"} | ${formatMb(
        row.object?.sizeBytes
      )} | ${formatDate(row.audio?.uploadedAt)} | ${
        row.localFile ? row.localFile.name : "—"
      } |`
    );
  }

  if (orphans.length > 0) {
    lines.push("");
    lines.push("## Objetos huérfanos en Storage");
    lines.push("");
    lines.push("Objetos en `audio/` que ningún tema referencia.");
    lines.push("");
    lines.push("| Objeto | Tamaño | Actualizado |");
    lines.push("| --- | --- | --- |");
    for (const [name, object] of orphans) {
      lines.push(
        `| ${name} | ${formatMb(object.sizeBytes)} | ${formatDate(object.updated)} |`
      );
    }
  }

  if (unmatched.length > 0) {
    lines.push("");
    lines.push("## Archivos sin tema");
    lines.push("");
    lines.push("Archivos locales cuyo `slug` no corresponde a ningún tema.");
    lines.push("");
    lines.push("| Archivo | Slug calculado |");
    lines.push("| --- | --- |");
    for (const item of unmatched) {
      lines.push(`| ${item.name} | ${item.slug} |`);
    }
  }

  if (unsupported.length > 0) {
    lines.push("");
    lines.push("## Formato no soportado");
    lines.push("");
    lines.push("Solo se suben `.mp3` y `.m4a`.");
    lines.push("");
    lines.push("| Archivo | Extensión |");
    lines.push("| --- | --- |");
    for (const item of unsupported) {
      lines.push(`| ${item.name} | ${item.ext} |`);
    }
  }

  if (duplicates.length > 0) {
    lines.push("");
    lines.push("## Archivos duplicados por slug");
    lines.push("");
    lines.push("Mismo tema con más de un archivo local; se tomó el último.");
    lines.push("");
    lines.push("| Archivo | Slug |");
    lines.push("| --- | --- |");
    for (const item of duplicates) {
      lines.push(`| ${item.name} | ${item.slug} |`);
    }
  }

  lines.push("");

  const outPath = path.resolve(out);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, lines.join("\n"), "utf-8");

  console.log(`Temas: ${rows.length} · con audio: ${conAudio} · falta subir: ${faltaSubir} · sin audio: ${sinAudio}`);
  console.log(`Objetos en Storage: ${objects.size} · huérfanos: ${orphans.length}`);
  if (local) {
    console.log(`Archivos locales: ${localFiles.length} · sin tema: ${unmatched.length} · no soportados: ${unsupported.length}`);
  }
  console.log(`Reporte escrito en ${outPath}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  const serviceAccount = JSON.parse(
    readFileSync(path.join(APP, "serviceAccountKey.json"), "utf-8")
  );
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });

  if (args.manifest) {
    await runManifestMode({ dir: args.dir, manifest: args.manifest });
    return;
  }

  await runReportMode({ dir: args.dir, out: args.out });
}

main().catch((error) => {
  console.error("Error generando el estado del audio:", error);
  process.exit(1);
});
