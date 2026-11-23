// scripts/uploadAudio.js
//
// Carga masiva de audio por tema (mp3/m4a). DRY-RUN POR DEFECTO.
//
// Uso:
//   npm run audio:upload -- --dir "D:\mp3"                 → muestra el mapeo, no sube nada
//   npm run audio:upload -- --dir "D:\mp3" --apply         → sube
//   ... --replace     reemplaza el audio que ya tenga el tema
//   ... --create      crea el tema si no existe (queda solo con audio)
//
// Mismo contrato que /api/audio/finalize: sube a `audio/<slug>-<ts>.<ext>`,
// valida MIME y tamaño reales con el Admin SDK y recién entonces escribe
// `temas/{slug}.audio`. Si el doc ya tenía audio, el objeto anterior se borra
// después de escribir el nuevo.
//
import admin from "firebase-admin";
import { readFileSync, readdirSync, statSync } from "fs";
import path from "path";
import {
  STORAGE_BUCKET,
  MAX_AUDIO_BYTES,
  isAllowedAudioMime,
  buildAudioPath,
} from "../lib/storage.js";
import { slugify, isSlug } from "../lib/slug.js";

const AUDIO_EXTENSIONS = {
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
};

const UPLOADED_BY = "script:uploadAudio";

function parseArgs(argv) {
  const args = { dir: null, apply: false, replace: false, create: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir") args.dir = argv[(i += 1)] ?? null;
    else if (arg === "--apply") args.apply = true;
    else if (arg === "--replace") args.replace = true;
    else if (arg === "--create") args.create = true;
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
      found.push({ file: full, name: entry.name });
    }
  };
  walk(dir);
  return found;
}

async function main() {
  const { dir, apply, replace, create } = parseArgs(process.argv.slice(2));

  if (!dir) {
    console.error('Falta --dir. Ejemplo: npm run audio:upload -- --dir "D:\\mp3"');
    process.exit(1);
  }

  const serviceAccount = JSON.parse(
    readFileSync("./serviceAccountKey.json", "utf-8")
  );
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });

  const db = admin.firestore();
  const bucket = admin.storage().bucket(STORAGE_BUCKET);

  const temasSnap = await db.collection("temas").get();
  const temas = new Map(temasSnap.docs.map((doc) => [doc.id, doc.data() ?? {}]));

  const results = {
    uploaded: [],
    wouldUpload: [],
    skipped: [],
    rejected: [],
    errors: [],
  };

  for (const item of listLocalFiles(dir)) {
    const ext = path.extname(item.name).toLowerCase();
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

main().catch((error) => {
  console.error("Error en la carga de audio:", error);
  process.exit(1);
});
