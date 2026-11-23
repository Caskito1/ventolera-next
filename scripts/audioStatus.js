// scripts/audioStatus.js
//
// Estado del audio por tema. Read-only: no escribe en Firestore ni en Storage.
// Cruza tres fuentes:
//   1. Firestore `temas` (qué temas existen y cuáles tienen `audio`).
//   2. Storage `audio/` (qué objetos hay realmente y si el doc los referencia).
//   3. Opcional: una carpeta local con los mp3/m4a pendientes de subir.
//
// Uso:
//   npm run audio:status                          (solo Firestore + Storage)
//   npm run audio:status -- --dir "D:\mp3"        (agrega la carpeta local)
//   npm run audio:status -- --out docs/x.md       (cambia el destino, default docs/estado-audio.md)
//
import admin from "firebase-admin";
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "fs";
import path from "path";
import { STORAGE_BUCKET } from "../lib/storage.js";
import { slugify } from "../lib/slug.js";

const AUDIO_EXTENSIONS = [".mp3", ".m4a"];

function parseArgs(argv) {
  const args = { dir: null, out: "docs/estado-audio.md" };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dir") args.dir = argv[(i += 1)] ?? null;
    else if (argv[i] === "--out") args.out = argv[(i += 1)] ?? args.out;
  }
  return args;
}

function listLocalFiles(dir) {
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
        supported: AUDIO_EXTENSIONS.includes(ext),
        sizeBytes: statSync(full).size,
        slug: slugify(path.basename(entry.name, ext)),
      });
    }
  };
  walk(dir);
  return found;
}

const formatMb = (bytes) =>
  bytes ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : "—";

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().slice(0, 10);
}

async function main() {
  const { dir, out } = parseArgs(process.argv.slice(2));

  const serviceAccount = JSON.parse(
    readFileSync("./serviceAccountKey.json", "utf-8")
  );
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });

  const db = admin.firestore();
  const bucket = admin.storage().bucket(STORAGE_BUCKET);

  // 1. Firestore
  const temasSnap = await db.collection("temas").get();
  const temas = temasSnap.docs.map((doc) => {
    const data = doc.data() ?? {};
    return {
      slug: doc.id,
      tema: data.tema ?? doc.id,
      disco: data.disco ?? "",
      audio: data.audio ?? null,
    };
  });

  // 2. Storage
  const [files] = await bucket.getFiles({ prefix: "audio/" });
  const objects = new Map();
  for (const file of files) {
    const [metadata] = await file.getMetadata();
    objects.set(file.name, {
      sizeBytes: Number(metadata?.size) || 0,
      updated: metadata?.updated ?? null,
    });
  }

  const referenced = new Set(
    temas.map((tema) => tema.audio?.storagePath).filter(Boolean)
  );

  // 3. Carpeta local (opcional)
  let local = null;
  if (dir) {
    local = listLocalFiles(dir);
  }
  const localBySlug = new Map();
  const duplicates = [];
  for (const item of local ?? []) {
    if (!item.supported) continue;
    if (localBySlug.has(item.slug)) duplicates.push(item);
    localBySlug.set(item.slug, item);
  }

  const rows = temas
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

  const unmatched = (local ?? []).filter(
    (item) => item.supported && !temas.some((tema) => tema.slug === item.slug)
  );
  const unsupported = (local ?? []).filter((item) => !item.supported);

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
      `- Archivos locales: **${local.length}** · pendientes de subir: **${faltaSubir}** · sin tema: **${unmatched.length}** · formato no soportado: **${unsupported.length}**`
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
    console.log(`Archivos locales: ${local.length} · sin tema: ${unmatched.length} · no soportados: ${unsupported.length}`);
  }
  console.log(`Reporte escrito en ${outPath}`);
}

main().catch((error) => {
  console.error("Error generando el estado del audio:", error);
  process.exit(1);
});
