// scripts/uploadAudio.js
//
// Carga masiva de audio por tema (mp3/m4a). DRY-RUN POR DEFECTO.
//
// Dos modos:
//
// 1) Por carpeta (comportamiento original):
//   npm run audio:upload -- --dir "D:\mp3"                 → muestra el mapeo, no sube nada
//   npm run audio:upload -- --dir "D:\mp3" --apply         → sube
//   ... --replace     reemplaza el audio que ya tenga el tema
//   ... --create      crea el tema si no existe (queda solo con audio)
//
// 2) Por manifiesto (repertorio activo, `docs/operacion/repertorio-activo.md`):
//   npm run audio:upload -- --manifest --dir "D:\mp3"          → dry-run del estado deseado
//   npm run audio:upload -- --manifest --dir "D:\mp3" --apply   → sube y reescribe el bloque
//
// Mismo contrato que /api/audio/finalize: sube a `audio/<slug>-<ts>.<ext>`,
// valida MIME y tamaño reales con el Admin SDK y recién entonces escribe
// `temas/{slug}.audio`. Si el doc ya tenía audio, el objeto anterior se borra
// después de escribir el nuevo.
import admin from "firebase-admin";
import { readFileSync, statSync, writeFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import {
  STORAGE_BUCKET,
  MAX_AUDIO_BYTES,
  isAllowedAudioMime,
  buildAudioPath,
} from "../lib/storage.js";
import { slugify, isSlug } from "../lib/slug.js";
import {
  AUDIO_EXTENSIONS,
  BLOCKING_STATES,
  UPLOADABLE_STATES,
  buildEstadoBlock,
  evaluateRows,
  listLocalFiles,
  parseManifest,
  replaceEstadoBlock,
  resolveFiles,
} from "./manifest.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); // VentoleraApp/
const PARENT = path.resolve(APP, ".."); // opencode-VentoleraApp/
const DEFAULT_MANIFEST = path.join(PARENT, "docs", "operacion", "repertorio-activo.md");

const UPLOADED_BY = "script:uploadAudio";

function parseArgs(argv) {
  const args = {
    dir: null,
    apply: false,
    replace: false,
    create: false,
    manifest: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir") args.dir = argv[(i += 1)] ?? null;
    else if (arg === "--apply") args.apply = true;
    else if (arg === "--replace") args.replace = true;
    else if (arg === "--create") args.create = true;
    else if (arg === "--manifest") args.manifest = DEFAULT_MANIFEST;
    else if (arg.startsWith("--manifest=")) {
      args.manifest = path.resolve(arg.slice("--manifest=".length));
    }
  }
  return args;
}

async function loadTemas(db) {
  const temasSnap = await db.collection("temas").get();
  return new Map(temasSnap.docs.map((doc) => [doc.id, doc.data() ?? {}]));
}

async function loadObjects(bucket) {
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

function readServiceAccount() {
  return JSON.parse(readFileSync(path.join(APP, "serviceAccountKey.json"), "utf-8"));
}

async function runFolderMode({ dir, apply, replace, create }, db, bucket) {
  const temas = await loadTemas(db);

  const results = {
    uploaded: [],
    wouldUpload: [],
    skipped: [],
    rejected: [],
    errors: [],
  };

  for (const item of listLocalFiles(dir)) {
    const ext = item.ext;
    const mimeType = AUDIO_EXTENSIONS[ext];

    if (!mimeType) {
      results.rejected.push({ ...item, reason: `formato ${ext || "sin extensión"}` });
      continue;
    }

    const base = path.basename(item.name, ext);
    const slug = slugify(base);

    if (!isSlug(slug)) {
      results.rejected.push({ ...item, reason: "nombre no genera un slug válido" });
      continue;
    }

    const sizeBytes = statSync(item.file).size;
    if (sizeBytes <= 0 || sizeBytes > MAX_AUDIO_BYTES) {
      results.rejected.push({ ...item, reason: "tamaño inválido (0 o > 25 MB)" });
      continue;
    }

    const existing = temas.get(slug);
    if (!existing && !create) {
      results.skipped.push({ ...item, slug, reason: "no existe el tema (usar --create)" });
      continue;
    }

    const previousPath = existing?.audio?.storagePath ?? null;
    if (previousPath && !replace) {
      results.skipped.push({ ...item, slug, reason: "el tema ya tiene audio (usar --replace)" });
      continue;
    }

    const storagePath = buildAudioPath(slug, mimeType);
    const temaName = existing?.tema ?? base;

    if (!apply) {
      results.wouldUpload.push({ ...item, slug, tema: temaName, mimeType, storagePath });
      console.log(`[dry-run] ${item.name} → ${temaName} (${slug}) · ${mimeType}`);
      continue;
    }

    try {
      await bucket.upload(item.file, {
        destination: storagePath,
        metadata: { contentType: mimeType },
      });

      // Validación con los metadatos reales, igual que `finalize`.
      const file = bucket.file(storagePath);
      const [metadata] = await file.getMetadata();
      const realMime = metadata?.contentType;
      const realSize = Number(metadata?.size) || 0;

      if (!isAllowedAudioMime(realMime) || realSize <= 0 || realSize > MAX_AUDIO_BYTES) {
        await file.delete().catch(() => {});
        results.rejected.push({ ...item, slug, reason: `objeto inválido (${realMime}, ${realSize} B)` });
        continue;
      }

      const uploadedAt = new Date().toISOString();
      const data = {
        audio: {
          storagePath,
          mimeType: realMime,
          sizeBytes: realSize,
          durationSec: null,
          uploadedAt,
          uploadedBy: UPLOADED_BY,
        },
        updatedAt: uploadedAt,
      };

      if (!existing) {
        data.tema = temaName;
        data.createdAt = uploadedAt;
      }

      await db.collection("temas").doc(slug).set(data, { merge: true });

      if (previousPath && previousPath !== storagePath) {
        await bucket
          .file(previousPath)
          .delete()
          .catch((err) =>
            console.warn(`No se pudo borrar el audio anterior de ${slug}:`, err?.message)
          );
      }

      temas.set(slug, { ...(existing ?? {}), ...data });
      results.uploaded.push({ ...item, slug, tema: temaName, storagePath });
      console.log(`✅ ${item.name} → ${temaName} (${slug})`);
    } catch (error) {
      results.errors.push({ ...item, slug, reason: error?.message ?? String(error) });
      console.error(`💥 ${item.name}: ${error?.message ?? error}`);
    }
  }

  const mode = apply ? "APLICADO" : "DRY-RUN (nada escrito)";
  console.log("");
  console.log(`Modo: ${mode}`);
  console.log(`Subidos: ${results.uploaded.length} · a subir: ${results.wouldUpload.length} · salteados: ${results.skipped.length} · rechazados: ${results.rejected.length} · errores: ${results.errors.length}`);

  for (const group of ["skipped", "rejected", "errors"]) {
    for (const row of results[group]) {
      console.log(`  ${group}: ${row.name} — ${row.reason}`);
    }
  }

  if (!apply && results.wouldUpload.length > 0) {
    console.log("");
    console.log("Para subir de verdad, repetir con --apply.");
  }

  if (results.errors.length > 0) process.exit(1);
}

/** Sube un archivo y devuelve el objeto `audio` que se escribió en el doc. */
async function uploadRow(db, bucket, row, previousPath) {
  const mimeType = AUDIO_EXTENSIONS[row.file.ext];
  if (!mimeType) throw new Error(`formato ${row.file.ext || "desconocido"} no soportado`);

  if (row.file.sizeBytes <= 0 || row.file.sizeBytes > MAX_AUDIO_BYTES) {
    throw new Error(`tamaño inválido (${row.file.sizeBytes} B; máximo ${MAX_AUDIO_BYTES})`);
  }

  const storagePath = buildAudioPath(row.slug, mimeType);

  await bucket.upload(row.file.file, {
    destination: storagePath,
    metadata: { contentType: mimeType },
  });

  const file = bucket.file(storagePath);
  const [metadata] = await file.getMetadata();
  const realMime = metadata?.contentType;
  const realSize = Number(metadata?.size) || 0;

  if (!isAllowedAudioMime(realMime) || realSize <= 0 || realSize > MAX_AUDIO_BYTES) {
    await file.delete().catch(() => {});
    throw new Error(`objeto inválido (${realMime}, ${realSize} B)`);
  }

  const uploadedAt = new Date().toISOString();
  const audio = {
    storagePath,
    mimeType: realMime,
    sizeBytes: realSize,
    durationSec: null,
    uploadedAt,
    uploadedBy: UPLOADED_BY,
    tipo: row.tipo,
    originalName: row.file.name,
  };

  await db.collection("temas").doc(row.slug).set(
    { audio, updatedAt: uploadedAt },
    { merge: true }
  );

  // Recién después de escribir el doc se borra el objeto anterior.
  if (previousPath && previousPath !== storagePath) {
    await bucket
      .file(previousPath)
      .delete()
      .catch((err) =>
        console.warn(`No se pudo borrar el audio anterior de ${row.slug}:`, err?.message)
      );
  }

  return audio;
}

async function runManifestMode({ dir, apply, manifest }, db, bucket) {
  const parsed = parseManifest(manifest);

  if (parsed.errors.length > 0) {
    console.error(`El manifiesto tiene errores (${parsed.filePath}):`);
    for (const error of parsed.errors) {
      console.error(`  línea ${error.line}: ${error.message}`);
    }
    console.error("No se sube nada hasta corregirlos.");
    process.exit(1);
  }

  console.log(`Manifiesto: ${parsed.filePath}`);
  console.log(`Filas: ${parsed.activo.length} activos + ${parsed.mantenimiento.length} mantenimiento`);

  const temas = await loadTemas(db);
  const objects = await loadObjects(bucket);

  if (!dir && apply) {
    console.error('Falta --dir: no se puede aplicar el manifiesto sin la carpeta de archivos.');
    process.exit(1);
  }

  let extra = [];
  if (dir) {
    ({ extra } = resolveFiles(dir, parsed.rows));
    console.log(`Carpeta: ${dir}`);
  }

  const evaluated = evaluateRows(parsed.rows, temas, objects);

  console.log("");
  console.log("| Tema | Tipo | Estado | Archivo | Acción |");
  console.log("| --- | --- | --- | --- | --- |");
  for (const row of evaluated) {
    const action = UPLOADABLE_STATES.includes(row.state)
      ? row.file
        ? "subir"
        : "sin archivo local"
      : "—";
    console.log(
      `| ${row.tema} | ${row.tipo || "—"} | ${row.state} | ${
        row.file ? row.file.name : "—"
      } | ${action} |`
    );
    if (row.missingFile) console.log(`    ⚠ ${row.tema}: ${row.missingFile}`);
    if (row.ambiguous) console.log(`    ⚠ ${row.tema}: ambiguo → ${row.ambiguous.join(", ")}`);
  }

  if (extra.length > 0) {
    console.log("");
    console.log("Archivos sin fila (no se suben):");
    for (const file of extra) console.log(`  - ${file.name} (${file.slug})`);
  }

  const blocking = evaluated.filter((row) => BLOCKING_STATES.includes(row.state));
  const pending = evaluated.filter((row) => row.state === "pendiente" && !row.file);

  const counts = (state) =>
    evaluated.filter((row) => row.scope === "activo" && row.state === state).length;
  console.log("");
  console.log(
    `Activos: ${parsed.activo.length} · cargados ${counts("cargado")} · sin metadatos ${counts(
      "cargado (sin metadatos)"
    )} · pendientes ${counts("pendiente")} · recargar ${counts("recargar")} · sin tema ${counts(
      "sin tema"
    )}`
  );

  if (blocking.length > 0) {
    console.error("");
    console.error("Filas con error (bloquean --apply):");
    for (const row of blocking) {
      console.error(`  - ${row.tema}: ${row.state}${row.missingFile ? ` — ${row.missingFile}` : ""}`);
    }
    if (apply) {
      console.error("No se aplicó nada.");
      process.exit(1);
    }
    console.log("(en dry-run, corrigiendo esto se puede aplicar)");
  }

  if (!apply) {
    const uploadable = evaluated.filter(
      (row) => UPLOADABLE_STATES.includes(row.state) && row.file
    );
    console.log("");
    console.log(
      `DRY-RUN (nada escrito): ${uploadable.length} archivo(s) a subir · ${pending.length} tema(s) sin archivo local.`
    );
    if (uploadable.length > 0) console.log("Para subir de verdad, repetir con --apply.");
    return;
  }

  const results = { uploaded: [], skipped: [], errors: [] };
  for (const row of evaluated) {
    if (!UPLOADABLE_STATES.includes(row.state)) {
      results.skipped.push({ row, reason: `${row.state}` });
      continue;
    }
    if (!row.file) {
      results.skipped.push({ row, reason: "sin archivo local" });
      continue;
    }
    try {
      const previousPath = temas.get(row.slug)?.audio?.storagePath ?? null;
      const audio = await uploadRow(db, bucket, row, previousPath);
      results.uploaded.push({ row, audio });
      console.log(`✅ ${row.tema} ← ${row.file.name} (${audio.sizeBytes} B)`);
    } catch (error) {
      results.errors.push({ row, reason: error?.message ?? String(error) });
      console.error(`💥 ${row.tema}: ${error?.message ?? error}`);
    }
  }

  // Releer el estado real y reescribir solo el bloque generado.
  const temasAfter = await loadTemas(db);
  const objectsAfter = await loadObjects(bucket);
  const evaluatedAfter = evaluateRows(parsed.rows, temasAfter, objectsAfter);
  const block = buildEstadoBlock({ rows: evaluatedAfter, temas: temasAfter, extra });
  const text = readFileSync(parsed.filePath, "utf-8");
  writeFileSync(parsed.filePath, replaceEstadoBlock(text, block), "utf-8");

  const countAfter = (state) =>
    evaluatedAfter.filter((row) => row.scope === "activo" && row.state === state).length;

  console.log("");
  console.log("APLICADO");
  console.log(
    `Subidos: ${results.uploaded.length} · salteados: ${results.skipped.length} · errores: ${results.errors.length}`
  );
  console.log(
    `Repertorio: cargados ${countAfter("cargado")} · sin metadatos ${countAfter(
      "cargado (sin metadatos)"
    )} · pendientes ${countAfter("pendiente")} · recargar ${countAfter("recargar")}`
  );
  console.log(`Bloque de estado actualizado en ${parsed.filePath}`);

  if (results.errors.length > 0) process.exit(1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!args.dir && !args.manifest) {
    console.error('Falta --dir. Ejemplo: npm run audio:upload -- --dir "D:\\mp3"');
    process.exit(1);
  }

  admin.initializeApp({ credential: admin.credential.cert(readServiceAccount()) });

  const db = admin.firestore();
  const bucket = admin.storage().bucket(STORAGE_BUCKET);

  if (args.manifest) {
    await runManifestMode(args, db, bucket);
    return;
  }

  await runFolderMode(args, db, bucket);
}

main().catch((error) => {
  console.error("Error en la carga de audio:", error);
  process.exit(1);
});
