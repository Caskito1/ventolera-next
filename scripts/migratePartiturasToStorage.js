// scripts/migratePartiturasToStorage.js
//
// Migración de PDFs de partituras desde Google Drive a Firebase Storage
// (Etapa 3.3). DRY-RUN POR DEFECTO: sin `--apply` no escribe en Firestore ni
// en Storage.
//
// Uso:
//   npm run partituras:migrate -- --drive-oauth                 → dry-run completo
//   npm run partituras:migrate -- --drive-oauth --limit 14      → dry-run del piloto (2 temas × 7)
//   npm run partituras:migrate -- --drive-oauth --limit 14 --apply --fail-fast
//   npm run partituras:migrate -- --apply --doc-id <id>
//   npm run partituras:migrate -- --apply --instrumento tuba
//   npm run partituras:migrate -- --verify-only
//   npm run partituras:migrate -- --restore backups/<run>.json --doc-id <id> --apply
//   npm run partituras:migrate -- --cleanup-temp [--apply]
//
// Fuentes:
//   - Firestore `partituras` (una lectura completa).
//   - Plan de 3.1 `.state/partituras-plan.json` (expectedPath por doc).
//   - Drive por las 7 carpetas de `app/api/upload/route.js:12-20`, clave
//     `driveFileId` (nunca el nombre).
//   - Storage `bandas/la-ventolera/partituras/` (incluye `.tmp/` para el reporte).
//
// Reglas:
//   - Se escribe SIEMPRE por `doc.id`; el path sale del doc ID sin el sufijo
//     del instrumento o de `slugify(tema)` si no coincide (3 docs anónimos).
//   - `version` nunca se incrementa desde el script: `existing.version ?? 1`.
//   - No se borran documentos, archivos de Drive ni objetos finales. Solo se
//     sobrescribe el mismo path al re-subir y se borran temporales locales y
//     `.tmp/` con `--cleanup-temp`.
//   - No se modifica `temas`.
import admin from "firebase-admin";
import { google } from "googleapis";
import dotenv from "dotenv";
import { createHash, randomBytes } from "crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "fs";
import os from "os";
import path from "path";
import { Transform } from "stream";
import { pipeline } from "stream/promises";
import { fileURLToPath } from "url";
import { slugify } from "../lib/slug.js";
import {
  MAX_PDF_BYTES,
  PARTITURA_INSTRUMENTOS,
  PARTITURAS_PREFIX,
  PARTITURAS_TEMP_PREFIX,
  PDF_MIME,
  STORAGE_BUCKET,
  isPartituraPathFor,
} from "../lib/storage.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PARENT = path.resolve(APP, "..");
const PLAN_PATH = path.join(APP, ".state", "partituras-plan.json");
const CHECKPOINT_PATH = path.join(APP, ".state", "partituras-migration.json");
const BACKUPS_DIR = path.join(APP, "backups");
const UPDATED_BY = "script:migratePartituras";
const STATE_PREFIX = `${PARTITURAS_PREFIX}/`;
const TEMP_PREFIX = `${PARTITURAS_TEMP_PREFIX}/`;
const MB = 1024 * 1024;

/* Las 7 carpetas del runtime (`app/api/upload/route.js:12-20`). */
const INSTRUMENT_FOLDERS = {
  "saxo-alto": "1QZ8gd1JhOcPdS3uPYNYKFmwjaGzRKvhi",
  "saxo-tenor": "1dMSDqVMR1xmPCsufb4mM57zWHQ-Mh-2Y",
  "saxo-bari": "1CdmFjhg6H1dewxlgADX2T6k6vHMipdFu",
  trombon: "1HiH2GyBS4-NLFrxO5dW79Xxd53zO_czB",
  "trompeta-01": "1oi9te5K25jn9E4Y_UsF_qIZRb3wub5dY",
  "trompeta-02": "1yq4esUpgeesqc2VQgLkrcCTUKjKD96SF",
  tuba: "1TNm8cuKErsg4aRKRdyc1WV9qPOYLys9l",
};

const INSTRUMENT_INDEX = new Map(
  PARTITURA_INSTRUMENTOS.map((instrumento, index) => [instrumento, index])
);

class AbortRun extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

class DocError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function warn(...args) {
  console.warn(...args);
}

function formatMb(bytes) {
  const value = Number(bytes);
  return Number.isFinite(value) && value > 0
    ? `${(value / MB).toFixed(1)} MB`
    : "—";
}

function cell(value, maxLength = 160) {
  const text = String(value ?? "—")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ");
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function md5Hex(base64) {
  if (!base64) return null;
  return Buffer.from(String(base64), "base64").toString("hex");
}

function sanitizeOriginalName(value) {
  if (typeof value !== "string") return null;
  const clean = value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 200);
  return clean || null;
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseArgs(argv) {
  const args = {
    apply: false,
    limit: null,
    docId: null,
    instrumento: null,
    driveOauth: false,
    verifyOnly: false,
    restore: null,
    resetCheckpoint: false,
    overwriteStorage: false,
    failFast: false,
    concurrency: 1,
    cleanupTemp: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[(i += 1)];

    if (arg === "--apply") args.apply = true;
    else if (arg === "--limit") args.limit = parsePositiveInt(next(), null);
    else if (arg.startsWith("--limit="))
      args.limit = parsePositiveInt(arg.slice("--limit=".length), null);
    else if (arg === "--doc-id") args.docId = next() ?? null;
    else if (arg.startsWith("--doc-id="))
      args.docId = arg.slice("--doc-id=".length) || null;
    else if (arg === "--instrumento") args.instrumento = next() ?? null;
    else if (arg.startsWith("--instrumento="))
      args.instrumento = arg.slice("--instrumento=".length) || null;
    else if (arg === "--drive-oauth") args.driveOauth = true;
    else if (arg === "--verify-only") args.verifyOnly = true;
    else if (arg === "--restore") args.restore = next() ?? null;
    else if (arg.startsWith("--restore="))
      args.restore = arg.slice("--restore=".length) || null;
    else if (arg === "--reset-checkpoint") args.resetCheckpoint = true;
    else if (arg === "--overwrite-storage") args.overwriteStorage = true;
    else if (arg === "--fail-fast") args.failFast = true;
    else if (arg === "--concurrency")
      args.concurrency = parsePositiveInt(next(), 1);
    else if (arg.startsWith("--concurrency="))
      args.concurrency = parsePositiveInt(
        arg.slice("--concurrency=".length),
        1
      );
    else if (arg === "--cleanup-temp") args.cleanupTemp = true;
    else warn(`Argumento desconocido: ${arg}`);
  }

  args.concurrency = Math.min(Math.max(args.concurrency, 1), 3);

  if (args.verifyOnly && args.apply) {
    throw new AbortRun("--verify-only no se combina con --apply.", 1);
  }
  if (args.cleanupTemp && args.restore) {
    throw new AbortRun("--cleanup-temp no se combina con --restore.", 1);
  }
  if (args.limit && (args.docId || args.instrumento)) {
    warn("--limit se ignora cuando hay --doc-id o --instrumento.");
  }

  return args;
}

function readServiceAccount() {
  const file = path.join(APP, "serviceAccountKey.json");
  if (!existsSync(file)) {
    throw new AbortRun(
      "Falta serviceAccountKey.json (gitignored) para Firestore y Storage.",
      1
    );
  }
  return JSON.parse(readFileSync(file, "utf-8"));
}

function buildDriveClient(args) {
  if (args.driveOauth) {
    dotenv.config({ path: path.join(APP, ".env.local") });

    const {
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET,
      GOOGLE_REDIRECT_URI,
      GOOGLE_REFRESH_TOKEN,
    } = process.env;

    const missing = [
      ["GOOGLE_CLIENT_ID", GOOGLE_CLIENT_ID],
      ["GOOGLE_CLIENT_SECRET", GOOGLE_CLIENT_SECRET],
      ["GOOGLE_REFRESH_TOKEN", GOOGLE_REFRESH_TOKEN],
    ]
      .filter(([, value]) => !value)
      .map(([name]) => name);

    if (missing.length > 0) {
      throw new AbortRun(
        `Faltan variables para --drive-oauth: ${missing.join(", ")}`,
        1
      );
    }

    const oauth2Client = new google.auth.OAuth2(
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET,
      GOOGLE_REDIRECT_URI
    );
    oauth2Client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });

    return {
      mode: "oauth (refresh_token)",
      drive: google.drive({ version: "v3", auth: oauth2Client }),
    };
  }

  const auth = new google.auth.GoogleAuth({
    keyFile: path.join(APP, "serviceAccountKey.json"),
    scopes: ["https://www.googleapis.com/auth/drive.readonly"],
  });

  return {
    mode: "service account",
    drive: google.drive({ version: "v3", auth }),
  };
}

function httpStatus(error) {
  return Number(
    error?.response?.status ?? error?.code ?? error?.status ?? 0
  );
}

function isRetryable(error) {
  const status = httpStatus(error);
  return status === 429 || status >= 500;
}

async function withRetry(
  fn,
  {
    retries = 3,
    delays = [1000, 4000, 10000],
    retryIf = isRetryable,
    label = "operación",
  } = {}
) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === retries || !retryIf(error)) throw error;
      const wait = delays[attempt] ?? delays[delays.length - 1] ?? 10000;
      warn(
        `${label}: ${httpStatus(error) || error.message}. Reintento ${
          attempt + 1
        }/${retries} en ${Math.round(wait / 1000)} s.`
      );
      await sleep(wait);
    }
  }
  throw lastError;
}

async function listFolder(drive, folderId) {
  const files = [];
  let pageToken;

  do {
    const response = await withRetry(
      () =>
        drive.files.list({
          q: `'${folderId}' in parents and trashed=false`,
          fields:
            "nextPageToken,files(id,name,size,md5Checksum,mimeType,parents,modifiedTime)",
          pageSize: 1000,
          pageToken,
          supportsAllDrives: true,
          includeItemsFromAllDrives: true,
        }),
      { label: "Drive list" }
    );

    files.push(...(response.data.files ?? []));
    pageToken = response.data.nextPageToken ?? undefined;
  } while (pageToken);

  return files;
}

async function inspectDrive(drive) {
  const folders = [];
  const byId = new Map();

  for (const [instrumento, folderId] of Object.entries(INSTRUMENT_FOLDERS)) {
    try {
      await withRetry(
        () =>
          drive.files.get({
            fileId: folderId,
            fields: "id,name",
            supportsAllDrives: true,
          }),
        { label: `Drive carpeta ${instrumento}` }
      );

      const files = await listFolder(drive, folderId);

      folders.push({
        instrumento,
        visible: true,
        fileCount: files.length,
        error: null,
      });

      for (const file of files) {
        if (file.mimeType === "application/vnd.google-apps.folder") continue;

        const sizeBytes = Number(file.size) || 0;
        const current = byId.get(file.id);

        if (current) {
          current.folders.add(instrumento);
        } else {
          byId.set(file.id, {
            id: file.id,
            name: file.name,
            sizeBytes,
            md5Checksum: file.md5Checksum
              ? String(file.md5Checksum).toLowerCase()
              : null,
            mimeType: file.mimeType ?? null,
            modifiedTime: file.modifiedTime ?? null,
            folders: new Set([instrumento]),
          });
        }
      }
    } catch (error) {
      folders.push({
        instrumento,
        visible: false,
        fileCount: 0,
        error: error?.code ?? error?.message ?? "error",
      });
    }
  }

  return { folders, byId };
}

function readPlan() {
  if (!existsSync(PLAN_PATH)) {
    throw new AbortRun(
      "Falta .state/partituras-plan.json. Generá el plan con scripts/partiturasStatus.js (3.1) antes de migrar.",
      1
    );
  }

  let plan;
  try {
    plan = JSON.parse(readFileSync(PLAN_PATH, "utf-8"));
  } catch {
    throw new AbortRun(
      "El plan .state/partituras-plan.json no es JSON válido.",
      1
    );
  }

  if (!Array.isArray(plan.docs) || plan.docs.length === 0) {
    throw new AbortRun("El plan no tiene la lista `docs`.", 1);
  }

  return plan;
}

function expectedPathFor(doc) {
  const instrumento = doc.instrumento;
  const id = String(doc.id ?? "");
  const suffix = `-${instrumento}`;
  const temaSlug =
    id.endsWith(suffix) && id.length > suffix.length
      ? id.slice(0, -suffix.length)
      : slugify(doc.tema);

  return {
    temaSlug,
    groupSlug: slugify(doc.tema),
    expectedPath: `${PARTITURAS_PREFIX}/${instrumento}/${temaSlug}.pdf`,
  };
}

async function loadStorage(bucket) {
  const [files] = await bucket.getFiles({ prefix: STATE_PREFIX });
  const finalObjects = new Map();
  const tempObjects = [];

  for (const file of files) {
    if (file.name.startsWith(TEMP_PREFIX)) {
      tempObjects.push(file.name);
      continue;
    }

    const [metadata] = await withRetry(() => file.getMetadata(), {
      retries: 1,
      delays: [1000],
      label: `Storage metadata ${file.name}`,
    });

    finalObjects.set(file.name, {
      name: file.name,
      sizeBytes: Number(metadata?.size) || 0,
      md5Hash: metadata?.md5Hash ?? null,
      contentType: metadata?.contentType ?? null,
      generation: metadata?.generation ?? null,
      updated: metadata?.updated ?? null,
    });
  }

  return { finalObjects, tempObjects };
}

function compareDriveWithObject(driveFile, object) {
  if (!driveFile || !object) return null;
  const source = driveFile.md5Checksum
    ? String(driveFile.md5Checksum).toLowerCase()
    : null;
  const target = md5Hex(object.md5Hash);
  if (source && target) return source === target;
  if (driveFile.sizeBytes && object.sizeBytes) {
    return driveFile.sizeBytes === object.sizeBytes;
  }
  return null;
}

function analyzeDocs({ docs, planById, drive, finalObjects, args }) {
  const pathGroups = new Map();
  const planMismatches = [];
  const planMissing = [];
  const pathDrifts = [];

  const entries = docs.map((doc) => {
    const { temaSlug, groupSlug, expectedPath } = expectedPathFor(doc);
    const planEntry = planById.get(doc.id);
    const pathValid =
      PARTITURA_INSTRUMENTOS.includes(doc.instrumento) &&
      isPartituraPathFor(expectedPath, doc.instrumento, temaSlug);

    if (!planEntry) planMissing.push(doc.id);
    else if (
      planEntry.expectedPath &&
      planEntry.expectedPath !== expectedPath
    ) {
      planMismatches.push({
        id: doc.id,
        plan: planEntry.expectedPath,
        computed: expectedPath,
      });
    }

    if (doc.storagePath && doc.storagePath !== expectedPath) {
      pathDrifts.push({
        id: doc.id,
        storagePath: doc.storagePath,
        expectedPath,
      });
    }

    const driveFile = doc.driveFileId
      ? drive.byId.get(doc.driveFileId) ?? null
      : null;
    const object = finalObjects.get(expectedPath) ?? null;
    const sourceMd5 = driveFile?.md5Checksum ?? null;
    const docMd5 = doc.checksumMd5
      ? String(doc.checksumMd5).toLowerCase()
      : null;
    const hashMatch = compareDriveWithObject(driveFile, object);

    let action;
    let reason = null;

    if (!doc.driveFileId) {
      action = "missing";
      reason = "Sin driveFileId";
    } else if (!driveFile) {
      action = "source_missing";
      reason = "El archivo no está visible en Drive";
    } else if (!pathValid) {
      action = "blocked";
      reason = "Instrumento o path inválido";
    } else if (
      driveFile.sizeBytes <= 0 ||
      driveFile.mimeType !== PDF_MIME ||
      driveFile.sizeBytes > MAX_PDF_BYTES
    ) {
      action = "invalid_source";
      reason = "Tamaño 0, MIME no PDF o >25 MB";
    } else if (doc.storagePath && doc.storagePath !== expectedPath) {
      action = "path_drift";
      reason = "storagePath distinto del path canónico";
    } else if (object) {
      if (doc.storagePath) {
        if (hashMatch === true && docMd5 === sourceMd5 && object.contentType === PDF_MIME) {
          action = "skip";
          reason = "Doc y objeto ya coinciden con Drive";
        } else if (hashMatch === true) {
          action = "adopt";
          reason = "Objeto correcto; falta completar el doc";
        } else {
          action = "storage_conflict";
          reason = "El objeto existente difiere de Drive";
        }
      } else if (hashMatch === true) {
        action = "adopt";
        reason = "Objeto correcto sin storagePath en el doc";
      } else {
        action = "storage_conflict";
        reason = "El objeto existente difiere de Drive";
      }
    } else if (doc.storagePath) {
      action = "repair";
      reason = "El doc apunta a un objeto que no existe";
    } else {
      action = "migrate";
      reason = "Sin objeto en el path esperado";
    }

    if (action === "storage_conflict" && args.overwriteStorage) {
      action = "migrate";
      reason = "storage_conflict + --overwrite-storage";
    }

    const group = pathGroups.get(expectedPath) ?? [];
    group.push(doc.id);
    pathGroups.set(expectedPath, group);

    return {
      id: doc.id,
      data: doc,
      tema: doc.tema ?? null,
      disco: doc.disco ?? null,
      instrumento: doc.instrumento ?? null,
      driveFileId: doc.driveFileId ?? null,
      storagePath: doc.storagePath ?? null,
      version: doc.version ?? null,
      temaSlug,
      groupSlug,
      expectedPath,
      driveFile,
      object,
      sourceMd5,
      action,
      reason,
    };
  });

  const collisions = [...pathGroups.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([pathValue, ids]) => ({ path: pathValue, ids }));

  return {
    entries,
    collisions,
    planMismatches,
    planMissing,
    pathDrifts,
  };
}

function compareEntries(a, b) {
  const tema = String(a.groupSlug).localeCompare(String(b.groupSlug), "es");
  if (tema !== 0) return tema;
  return (
    (INSTRUMENT_INDEX.get(a.instrumento) ?? 99) -
    (INSTRUMENT_INDEX.get(b.instrumento) ?? 99)
  );
}

function selectScope(entries, args, checkpoint) {
  if (args.docId) {
    return entries.filter((entry) => entry.id === args.docId);
  }

  if (args.instrumento) {
    return entries
      .filter((entry) => entry.instrumento === args.instrumento)
      .sort(compareEntries);
  }

  if (args.limit) {
    const batchKey = `limit:${args.limit}`;
    const storedBatch =
      checkpoint?.batches?.[batchKey] ??
      (checkpoint?.scope?.mode === "limit" &&
      checkpoint.scope.limit === args.limit
        ? checkpoint.scope.docIds
        : null);

    if (Array.isArray(storedBatch) && !args.resetCheckpoint) {
      const byId = new Map(entries.map((entry) => [entry.id, entry]));
      return storedBatch.map((id) => byId.get(id)).filter(Boolean);
    }

    // El piloto se arma por TEMAS COMPLETOS: se agrupa por tema y solo se
    // toman temas con las 7 partes migrables. Orden: (tema, instrumento).
    const candidates = entries
      .filter((entry) => entry.action === "migrate")
      .sort(compareEntries);
    const groups = new Map();

    for (const entry of candidates) {
      const group = groups.get(entry.groupSlug) ?? [];
      group.push(entry);
      groups.set(entry.groupSlug, group);
    }

    const completeThemes = [...groups.values()]
      .filter((group) => group.length === PARTITURA_INSTRUMENTOS.length)
      .sort((a, b) => compareEntries(a[0], b[0]));

    return completeThemes.flat().slice(0, args.limit);
  }

  return [...entries].sort(compareEntries);
}

function countActions(entries) {
  const counts = {
    total: entries.length,
    migrate: 0,
    missing: 0,
    source_missing: 0,
    invalid_source: 0,
    skip: 0,
    adopt: 0,
    repair: 0,
    storage_conflict: 0,
    blocked: 0,
    path_drift: 0,
  };

  for (const entry of entries) {
    counts[entry.action] = (counts[entry.action] ?? 0) + 1;
  }

  return counts;
}

function printFolders(folders) {
  console.log("Carpetas de Drive:");
  for (const folder of folders) {
    console.log(
      `  ${folder.instrumento}: ${folder.visible ? "visible" : "NO VISIBLE"}${
        folder.error ? ` (${folder.error})` : ""
      } · ${folder.fileCount} archivos`
    );
  }
}

function printSelection(selection) {
  const themes = new Map();
  for (const entry of selection) {
    themes.set(entry.groupSlug, (themes.get(entry.groupSlug) ?? 0) + 1);
  }

  console.log("");
  console.log(
    `Selección: ${selection.length} docs · ${themes.size} tema(s): ${[
      ...themes.entries(),
    ]
      .map(([tema, total]) => `${tema} (${total})`)
      .join(", ")}`
  );

  const rows = selection.slice(0, 60);
  console.log("");
  console.log(
    "| # | tema | instrumento | doc ID | acción | tamaño | md5 (12) | path |"
  );
  console.log("|---|---|---|---|---|---|---|---|");
  rows.forEach((entry, index) => {
    console.log(
      `| ${index + 1} | ${cell(entry.groupSlug, 40)} | ${
        entry.instrumento ?? "—"
      } | ${cell(entry.id, 50)} | ${entry.action} | ${formatMb(
        entry.driveFile?.sizeBytes
      )} | ${entry.driveFile?.md5Checksum?.slice(0, 12) ?? "—"} | ${cell(
        entry.expectedPath,
        90
      )} |`
    );
  });

  if (selection.length > rows.length) {
    console.log(
      `(tabla recortada a ${rows.length} de ${selection.length} docs)`
    );
  }
}

function printReport({ args, driveMode, drive, plan, docs, storage, analysis, selection, checkpoint, runId }) {
  const counts = countActions(analysis.entries);
  const foldersVisible = drive.folders.filter((folder) => folder.visible).length;

  console.log("");
  console.log("=== Migración de partituras a Storage — 3.3 ===");
  console.log(
    `Modo: ${
      args.restore
        ? "RESTORE"
        : args.cleanupTemp
          ? "CLEANUP-TEMP"
          : args.verifyOnly
            ? "VERIFY-ONLY"
            : args.apply
              ? "APPLY"
              : "DRY-RUN"
    }`
  );
  console.log(`Credencial Drive: ${driveMode}`);
  console.log(
    `Carpetas visibles: ${foldersVisible}/7 · archivos visibles: ${drive.byId.size}`
  );
  console.log(
    `Plan: ${path.relative(APP, PLAN_PATH)} (${plan.docs.length} docs, generado ${
      plan.generatedAt ?? "—"
    })`
  );
  console.log(`Firestore partituras: ${docs.length} docs`);
  console.log(
    `Storage: ${storage.finalObjects.size} objetos finales · ${storage.tempObjects.length} en .tmp/`
  );
  console.log(
    `Acciones: migrate ${counts.migrate} · missing ${counts.missing} · source_missing ${counts.source_missing} · invalid_source ${counts.invalid_source} · skip ${counts.skip} · adopt ${counts.adopt} · repair ${counts.repair} · conflict ${counts.storage_conflict} · blocked ${counts.blocked} · path_drift ${counts.path_drift}`
  );
  console.log(`Colisiones de path: ${analysis.collisions.length}`);
  if (analysis.planMissing.length > 0) {
    warn(
      `Docs fuera del plan (${analysis.planMissing.length}): ${analysis.planMissing
        .slice(0, 10)
        .join(", ")}${analysis.planMissing.length > 10 ? "…" : ""}`
    );
  }
  console.log(
    `Checkpoint: ${path.relative(APP, CHECKPOINT_PATH)} · run ${runId}${
      checkpoint?.scope?.docIds?.length ? " (existente)" : " (nuevo)"
    }`
  );
  console.log(
    `Backup: ${
      args.apply
        ? path.relative(APP, path.join(BACKUPS_DIR, `partituras-${runId}.json`))
        : "(se crea con --apply)"
    }`
  );

  printFolders(drive.folders);
  printSelection(selection);
}

async function downloadOnce(drive, fileId, tmpPath) {
  rmSync(tmpPath, { force: true });

  const response = await drive.files.get(
    { fileId, alt: "media", supportsAllDrives: true },
    { responseType: "stream" }
  );

  const hash = createHash("md5");
  let size = 0;

  const transform = new Transform({
    transform(chunk, encoding, callback) {
      hash.update(chunk);
      size += chunk.length;
      callback(null, chunk);
    },
  });

  await pipeline(response.data, transform, createWriteStream(tmpPath));

  return { size, md5: hash.digest("hex") };
}

async function downloadAndVerify(drive, entry, tmpPath) {
  const expectedSize = Number(entry.driveFile?.sizeBytes) || 0;
  const expectedMd5 = entry.driveFile?.md5Checksum ?? null;
  let last = null;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await withRetry(
        () => downloadOnce(drive, entry.driveFileId, tmpPath),
        { label: `Drive download ${entry.id}` }
      );

      const sizeOk = !expectedSize || result.size === expectedSize;
      const md5Ok = !expectedMd5 || result.md5 === expectedMd5;

      if (sizeOk && md5Ok) return { ...result, path: tmpPath };

      last = `tamaño ${result.size}/${expectedSize} · md5 ${result.md5}/${expectedMd5}`;
    } catch (error) {
      if (!isRetryable(error)) throw error;
      last = error.message;
    }

    if (attempt < 2) await sleep(1000);
  }

  throw new DocError(
    "invalid_source",
    `El archivo descargado no coincide con Drive (${last})`
  );
}

async function uploadFinal(bucket, tmpPath, targetPath) {
  await withRetry(
    () =>
      bucket.upload(tmpPath, {
        destination: targetPath,
        metadata: { contentType: PDF_MIME },
      }),
    { label: `Storage upload ${targetPath}` }
  );

  const [metadata] = await withRetry(
    () => bucket.file(targetPath).getMetadata(),
    { retries: 2, delays: [1000, 4000], label: `Storage metadata ${targetPath}` }
  );

  return {
    sizeBytes: Number(metadata?.size) || 0,
    md5Hash: metadata?.md5Hash ?? null,
    contentType: metadata?.contentType ?? null,
    generation: metadata?.generation ?? null,
  };
}

async function writePartituraDoc(db, entry, { sizeBytes, checksumMd5, originalName }) {
  const docRef = db.collection("partituras").doc(entry.id);
  const currentSnap = await docRef.get();
  const current = currentSnap.exists ? currentSnap.data() ?? {} : {};
  const version = Number.isInteger(current.version) ? current.version : 1;
  const now = new Date().toISOString();

  const data = {
    storagePath: entry.expectedPath,
    mimeType: PDF_MIME,
    sizeBytes,
    version,
    checksumMd5,
    updatedAt: now,
    updatedBy: UPDATED_BY,
    originalName: sanitizeOriginalName(originalName),
  };

  await withRetry(() => docRef.set(data, { merge: true }), {
    retries: 2,
    delays: [1000, 4000],
    retryIf: () => true,
    label: `Firestore ${entry.id}`,
  });

  const readBack = await docRef.get();
  const saved = readBack.exists ? readBack.data() ?? {} : {};

  if (
    saved.storagePath !== entry.expectedPath ||
    saved.version !== version ||
    saved.checksumMd5 !== checksumMd5
  ) {
    throw new DocError(
      "firestore",
      `El doc ${entry.id} no quedó con storagePath/version/checksum esperados`
    );
  }

  return version;
}

function setCheckpoint(ctx, id, status, extra = {}) {
  const previous = ctx.checkpointDocs[id] ?? {};
  ctx.checkpointDocs[id] = {
    ...previous,
    status,
    attempts: (previous.attempts ?? 0) + 1,
    updatedAt: new Date().toISOString(),
    ...extra,
  };
  saveCheckpoint(ctx);
}

function saveCheckpoint(ctx) {
  mkdirSync(path.dirname(CHECKPOINT_PATH), { recursive: true });
  const payload = {
    version: 1,
    runId: ctx.runId,
    updatedAt: new Date().toISOString(),
    scope: ctx.scope,
    batches: ctx.batches ?? {},
    docs: ctx.checkpointDocs,
  };
  const tmp = `${CHECKPOINT_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2));
  try {
    renameSync(tmp, CHECKPOINT_PATH);
  } catch {
    rmSync(CHECKPOINT_PATH, { force: true });
    renameSync(tmp, CHECKPOINT_PATH);
  }
}

function loadCheckpoint() {
  if (!existsSync(CHECKPOINT_PATH)) return null;
  try {
    return JSON.parse(readFileSync(CHECKPOINT_PATH, "utf-8"));
  } catch {
    throw new AbortRun(
      `El checkpoint ${path.relative(
        APP,
        CHECKPOINT_PATH
      )} no es JSON válido. Revisalo antes de seguir.`,
      1
    );
  }
}

function makeRunId() {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

function backupReplacer(key, value) {
  if (
    value &&
    typeof value === "object" &&
    typeof value.toDate === "function" &&
    typeof value.seconds === "number"
  ) {
    return { __type: "timestamp", value: value.toDate().toISOString() };
  }
  return value;
}

function decodeBackupValue(value) {
  if (value?.__type === "timestamp") {
    return admin.firestore.Timestamp.fromDate(new Date(value.value));
  }
  return value;
}

async function ensureBackup(ctx, db) {
  const file = path.join(BACKUPS_DIR, `partituras-${ctx.runId}.json`);

  if (existsSync(file)) {
    console.log(`Backup existente: ${path.relative(APP, file)}`);
    return file;
  }

  if (ctx.resume) {
    throw new AbortRun(
      `Falta el backup del run ${ctx.runId}: ${path.relative(
        APP,
        file
      )}. No se escribe sin backup.`,
      1
    );
  }

  const snap = await db.collection("partituras").get();
  const payload = {
    runId: ctx.runId,
    generatedAt: new Date().toISOString(),
    credentialMode: ctx.driveMode,
    count: snap.size,
    docs: snap.docs.map((doc) => ({
      id: doc.id,
      data: doc.data() ?? {},
    })),
  };

  mkdirSync(BACKUPS_DIR, { recursive: true });
  writeFileSync(
    file,
    JSON.stringify(payload, backupReplacer, 2),
    "utf-8"
  );
  console.log(`Backup: ${path.relative(APP, file)} (${payload.count} docs)`);
  return file;
}

async function processDoc(entry, ctx) {
  const { db, bucket, drive, args, stats, tempDir } = ctx;
  const base = {
    sourceFileId: entry.driveFileId,
    sourceSize: entry.driveFile?.sizeBytes ?? null,
    sourceMd5: entry.driveFile?.md5Checksum ?? null,
    storagePath: entry.expectedPath,
  };

  if (entry.action === "missing") {
    setCheckpoint(ctx, entry.id, "missing", { lastError: entry.reason });
    stats.missing += 1;
    return { status: "missing", ok: true };
  }

  if (entry.action === "source_missing") {
    setCheckpoint(ctx, entry.id, "source_missing", { lastError: entry.reason });
    stats.sourceMissing += 1;
    return { status: "source_missing", ok: true };
  }

  if (entry.action === "invalid_source") {
    setCheckpoint(ctx, entry.id, "failed", { lastError: entry.reason });
    stats.failed += 1;
    stats.consecutiveFailures += 1;
    return { status: "invalid_source", ok: false };
  }

  if (entry.action === "blocked") {
    setCheckpoint(ctx, entry.id, "failed", { lastError: entry.reason });
    stats.failed += 1;
    stats.consecutiveFailures += 1;
    return { status: "blocked", ok: false };
  }

  if (entry.action === "path_drift") {
    throw new AbortRun(
      `El doc ${entry.id} tiene storagePath distinto del path canónico. Revisar antes de migrar.`,
      2
    );
  }

  if (entry.action === "skip") {
    setCheckpoint(ctx, entry.id, "skipped", base);
    stats.skipped += 1;
    return { status: "skipped", ok: true };
  }

  if (entry.action === "storage_conflict") {
    setCheckpoint(ctx, entry.id, "failed", {
      ...base,
      lastError: entry.reason,
    });
    throw new DocError(
      "storage_conflict",
      `${entry.id}: el objeto existente difiere de Drive (usá --overwrite-storage para pisarlo).`
    );
  }

  const driveResponse = await withRetry(
    () =>
      drive.files.get({
        fileId: entry.driveFileId,
        fields: "id,name,size,md5Checksum,mimeType,trashed",
        supportsAllDrives: true,
      }),
    { label: `Drive file ${entry.id}` }
  );

  const driveFile = driveResponse.data;

  if (!driveFile || driveFile.trashed) {
    setCheckpoint(ctx, entry.id, "source_missing", {
      ...base,
      lastError: "El archivo no está visible en Drive",
    });
    stats.sourceMissing += 1;
    return { status: "source_missing", ok: true };
  }

  const sizeBytes = Number(driveFile.size) || 0;
  const sourceMd5 = driveFile.md5Checksum
    ? String(driveFile.md5Checksum).toLowerCase()
    : null;

  if (
    sizeBytes <= 0 ||
    driveFile.mimeType !== PDF_MIME ||
    sizeBytes > MAX_PDF_BYTES
  ) {
    setCheckpoint(ctx, entry.id, "failed", {
      ...base,
      lastError: "Tamaño 0, MIME no PDF o >25 MB",
    });
    stats.failed += 1;
    stats.consecutiveFailures += 1;
    return { status: "invalid_source", ok: false };
  }

  let checksumMd5 = sourceMd5;
  let finalObject = null;

  if (entry.action === "adopt") {
    const [metadata] = await withRetry(
      () => bucket.file(entry.expectedPath).getMetadata(),
      { retries: 1, delays: [1000], label: `Storage metadata ${entry.id}` }
    );

    const objectMd5 = md5Hex(metadata?.md5Hash);
    const objectSize = Number(metadata?.size) || 0;

    if (
      (sourceMd5 && objectMd5 !== sourceMd5) ||
      (sizeBytes && objectSize !== sizeBytes)
    ) {
      setCheckpoint(ctx, entry.id, "failed", {
        ...base,
        lastError: "El objeto existente no coincide con Drive",
      });
      throw new DocError(
        "storage_conflict",
        `${entry.id}: el objeto existente no coincide con Drive.`
      );
    }

    checksumMd5 = sourceMd5 ?? objectMd5;
    finalObject = {
      sizeBytes: objectSize,
      md5Hash: metadata?.md5Hash ?? null,
      contentType: metadata?.contentType ?? null,
      generation: metadata?.generation ?? null,
    };
  } else {
    const localPath = path.join(
      tempDir,
      `${createHash("sha1").update(entry.id).digest("hex")}.pdf`
    );

    try {
      let downloaded;
      try {
        const freshEntry = {
          ...entry,
          driveFile: {
            ...entry.driveFile,
            sizeBytes,
            md5Checksum: sourceMd5,
          },
        };
        downloaded = await downloadAndVerify(drive, freshEntry, localPath);
      } catch (error) {
        const status = httpStatus(error);
        if (status === 403 || status === 404) {
          setCheckpoint(ctx, entry.id, "source_missing", {
            ...base,
            lastError: error.message,
          });
          stats.sourceMissing += 1;
          return { status: "source_missing", ok: true };
        }
        throw error;
      }

      checksumMd5 = downloaded.md5;

      const uploaded = await uploadFinal(
        bucket,
        localPath,
        entry.expectedPath
      );

      if (
        uploaded.contentType !== PDF_MIME ||
        uploaded.sizeBytes !== downloaded.size ||
        md5Hex(uploaded.md5Hash) !== downloaded.md5
      ) {
        throw new DocError(
          "storage",
          `${entry.id}: el objeto subido no coincide en tamaño/MD5.`
        );
      }

      finalObject = uploaded;
      stats.objectsUploaded += 1;

      // Checkpoint antes de escribir el doc: si Firestore falla, el próximo
      // run adopta el objeto por hash.
      setCheckpoint(ctx, entry.id, "uploaded", {
        ...base,
        sourceSize: downloaded.size,
        sourceMd5: downloaded.md5,
        targetMd5: md5Hex(uploaded.md5Hash),
        targetGeneration: uploaded.generation,
      });
    } finally {
      rmSync(localPath, { force: true });
    }
  }

  const version = await writePartituraDoc(db, entry, {
    sizeBytes: finalObject?.sizeBytes ?? sizeBytes,
    checksumMd5,
    originalName: driveFile.name,
  });

  stats.docsWritten += 1;
  setCheckpoint(ctx, entry.id, entry.action === "adopt" ? "adopted" : "done", {
    ...base,
    sourceSize: finalObject?.sizeBytes ?? sizeBytes,
    sourceMd5: checksumMd5,
    targetMd5: md5Hex(finalObject?.md5Hash),
    targetGeneration: finalObject?.generation,
    version,
  });

  if (entry.action === "adopt") stats.adopted += 1;
  else if (entry.action === "repair") stats.repaired += 1;
  else stats.migrated += 1;

  return {
    status:
      entry.action === "adopt"
        ? "adopted"
        : entry.action === "repair"
          ? "repaired"
          : "migrated",
    ok: true,
  };
}

function shouldAbort(stats, args) {
  if (args.failFast && stats.failed > 0) return "--fail-fast";
  if (stats.consecutiveFailures >= 5) return "5 fallos consecutivos";
  if (stats.processed >= 20 && stats.failed / stats.processed > 0.1) {
    return "más de 10 % de fallos tras 20 docs";
  }
  return null;
}

async function runScope(selection, ctx) {
  const { args, stats } = ctx;
  let index = 0;

  const worker = async () => {
    while (!ctx.aborted) {
      const current = index;
      index += 1;
      if (current >= selection.length) return;

      const entry = selection[current];
      const label = `[${current + 1}/${selection.length}] ${entry.id}`;

      try {
        const result = await processDoc(entry, ctx);
        stats.processed += 1;
        if (result.ok) stats.consecutiveFailures = 0;
        console.log(`${label}: ${entry.action} → ${result.status}`);
      } catch (error) {
        stats.processed += 1;

        if (error instanceof AbortRun) {
          ctx.aborted = true;
          ctx.abortReason = error.message;
          throw error;
        }

        if (error instanceof DocError && error.kind === "firestore") {
          setCheckpoint(ctx, entry.id, "failed", {
            lastError: error.message,
          });
          stats.failed += 1;
          stats.consecutiveFailures += 1;
          ctx.aborted = true;
          ctx.abortReason = "fallo de escritura en Firestore";
          throw error;
        }

        stats.failed += 1;
        stats.consecutiveFailures += 1;
        setCheckpoint(ctx, entry.id, "failed", {
          lastError: error.message,
        });
        console.error(`${label}: ${entry.action} → error: ${error.message}`);
      }

      const abort = shouldAbort(stats, args);
      if (abort) {
        ctx.aborted = true;
        ctx.abortReason = abort;
      }
    }
  };

  const workers = Array.from(
    { length: Math.min(ctx.args.concurrency, selection.length) },
    () => worker()
  );

  await Promise.all(workers);

  if (ctx.aborted && ctx.abortReason) {
    console.error(`Run abortado: ${ctx.abortReason}`);
  }
}

async function runRestore(args, db) {
  const backupPath = path.resolve(APP, args.restore);

  if (!existsSync(backupPath)) {
    throw new AbortRun(`No existe el backup ${backupPath}.`, 1);
  }

  let payload;
  try {
    payload = JSON.parse(readFileSync(backupPath, "utf-8"));
  } catch {
    throw new AbortRun(`El backup ${backupPath} no es JSON válido.`, 1);
  }

  if (!Array.isArray(payload.docs)) {
    throw new AbortRun("El backup no tiene la lista `docs`.", 1);
  }
  if (payload.count !== payload.docs.length) {
    throw new AbortRun(
      `El backup declara ${payload.count} docs pero contiene ${payload.docs.length}. No se restaura.`,
      1
    );
  }

  let docs = payload.docs;
  if (args.docId) docs = docs.filter((item) => item.id === args.docId);
  if (args.instrumento) {
    docs = docs.filter(
      (item) => item.data?.instrumento === args.instrumento
    );
  }

  const fields = [
    "storagePath",
    "mimeType",
    "sizeBytes",
    "version",
    "checksumMd5",
    "updatedBy",
    "originalName",
  ];

  console.log(
    `Restore: ${path.relative(APP, backupPath)} · ${payload.docs.length} docs en el backup · ${docs.length} a restaurar`
  );

  if (!args.apply) {
    const withStoragePath = docs.filter(
      (item) => item.data?.storagePath
    ).length;
    console.log(
      `Dry-run: se borrarían los campos nuevos de ${
        docs.length - withStoragePath
      } docs y se restaurarían ${withStoragePath} con storagePath previo.`
    );
    return 0;
  }

  const FieldValue = admin.firestore.FieldValue;
  let restored = 0;
  let missingDocs = 0;
  const errors = [];

  for (const item of docs) {
    const docRef = db.collection("partituras").doc(item.id);
    const snap = await docRef.get();

    if (!snap.exists) {
      missingDocs += 1;
      warn(`Restore: el doc ${item.id} ya no existe; se salta.`);
      continue;
    }

    const original = item.data ?? {};
    const update = {};

    for (const field of fields) {
      if (Object.prototype.hasOwnProperty.call(original, field)) {
        update[field] = decodeBackupValue(original[field]);
      } else {
        update[field] = FieldValue.delete();
      }
    }

    if (Object.prototype.hasOwnProperty.call(original, "updatedAt")) {
      update.updatedAt = decodeBackupValue(original.updatedAt);
    } else {
      update.updatedAt = FieldValue.delete();
    }

    try {
      await withRetry(() => docRef.update(update), {
        retries: 2,
        delays: [1000, 4000],
        retryIf: () => true,
        label: `Restore ${item.id}`,
      });
      restored += 1;
    } catch (error) {
      errors.push(`${item.id}: ${error.message}`);
    }
  }

  let withPath = 0;
  for (const item of docs) {
    const snap = await db
      .collection("partituras")
      .doc(item.id)
      .get();
    if (snap.exists && snap.data()?.storagePath) withPath += 1;
  }

  console.log(
    `Restore aplicado: ${restored} docs restaurados · ${missingDocs} inexistentes · ${docs.length - withPath} sin storagePath · ${errors.length} errores`
  );
  for (const error of errors) console.error(`  ${error}`);

  return errors.length > 0 ? 1 : 0;
}

async function runCleanupTemp(args, bucket) {
  const [files] = await bucket.getFiles({ prefix: TEMP_PREFIX });
  console.log(
    `Temporales .tmp/: ${files.length}${
      files.length > 0 ? ` → ${files.map((file) => file.name).join(", ")}` : ""
    }`
  );

  if (!args.apply) {
    console.log("Dry-run: no se borró nada.");
    return 0;
  }

  let deleted = 0;
  for (const file of files) {
    await file.delete();
    deleted += 1;
  }

  const [after] = await bucket.getFiles({ prefix: TEMP_PREFIX });
  console.log(`Temporales borrados: ${deleted} · quedan: ${after.length}`);
  return after.length === 0 ? 0 : 1;
}

function printSummary(ctx) {
  const { stats } = ctx;
  console.log("");
  console.log("Resumen:");
  console.log(
    `  migrados ${stats.migrated} · adoptados ${stats.adopted} · reparados ${stats.repaired} · skip ${stats.skipped} · sin PDF ${stats.missing} · fuente faltante ${stats.sourceMissing} · fallidos ${stats.failed}`
  );
  console.log(
    `  escrituras: ${stats.docsWritten} docs · ${stats.objectsUploaded} objetos`
  );
  if (ctx.aborted) console.log(`  abortado: ${ctx.abortReason}`);
  console.log(
    `  checkpoint: ${path.relative(APP, CHECKPOINT_PATH)} · run ${ctx.runId}`
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const serviceAccount = readServiceAccount();

  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    storageBucket: STORAGE_BUCKET,
  });

  const db = admin.firestore();
  const bucket = admin.storage().bucket(STORAGE_BUCKET);

  if (args.cleanupTemp) {
    return runCleanupTemp(args, bucket);
  }

  if (args.restore) {
    return runRestore(args, db);
  }

  const plan = readPlan();
  const planById = new Map(plan.docs.map((entry) => [entry.id, entry]));

  const { mode: driveMode, drive } = buildDriveClient(args);
  const driveData = await inspectDrive(drive);
  const foldersVisible = driveData.folders.filter(
    (folder) => folder.visible
  ).length;

  const docsSnap = await db.collection("partituras").get();
  const docs = docsSnap.docs.map((doc) => ({
    ...(doc.data() ?? {}),
    id: doc.id,
  }));

  const storage = await loadStorage(bucket);
  const analysis = analyzeDocs({
    docs,
    planById,
    drive: driveData,
    finalObjects: storage.finalObjects,
    args,
  });

  if (analysis.collisions.length > 0) {
    console.error("Colisiones de path (se aborta sin escribir):");
    for (const collision of analysis.collisions) {
      console.error(`  ${collision.path}: ${collision.ids.join(", ")}`);
    }
    return 2;
  }

  if (analysis.planMismatches.length > 0) {
    console.error("El plan y el doc no coinciden en el path (se aborta):");
    for (const mismatch of analysis.planMismatches) {
      console.error(
        `  ${mismatch.id}: plan ${mismatch.plan} · calculado ${mismatch.computed}`
      );
    }
    return 2;
  }

  if (analysis.pathDrifts.length > 0) {
    console.error("Docs con storagePath fuera del path canónico (se aborta):");
    for (const drift of analysis.pathDrifts) {
      console.error(`  ${drift.id}: ${drift.storagePath}`);
    }
    return 2;
  }

  if (foldersVisible < 7) {
    printFolders(driveData.folders);
    console.error(
      `Credencial incompleta: ${foldersVisible}/7 carpetas visibles. No se escribe.`
    );
    return 2;
  }

  const docsWithDriveId = docs.filter((doc) => doc.driveFileId).length;
  if (driveData.byId.size === 0 && docsWithDriveId > 0) {
    console.error(
      "La credencial no ve archivos en las 7 carpetas. Probá la otra credencial (--drive-oauth o service account) antes de escribir."
    );
    return 2;
  }

  let checkpoint = loadCheckpoint();
  if (args.resetCheckpoint) {
    console.log("Checkpoint reiniciado por --reset-checkpoint.");
    checkpoint = null;
  }

  const batchKey = args.limit ? `limit:${args.limit}` : null;
  const storedBatch = batchKey
    ? checkpoint?.batches?.[batchKey] ??
      (checkpoint?.scope?.mode === "limit" &&
      checkpoint.scope.limit === args.limit
        ? checkpoint.scope.docIds
        : null)
    : null;

  const canResume =
    !args.docId &&
    !args.instrumento &&
    Boolean(args.limit) &&
    Array.isArray(storedBatch) &&
    !args.resetCheckpoint;

  const runId = canResume ? checkpoint.runId : makeRunId();
  let selection = selectScope(analysis.entries, args, checkpoint);

  if (
    args.verifyOnly &&
    !args.docId &&
    !args.instrumento &&
    !args.limit
  ) {
    selection = analysis.entries
      .filter((entry) => entry.storagePath)
      .sort(compareEntries);
  }

  const batches = { ...(checkpoint?.batches ?? {}) };
  if (batchKey && !args.docId && !args.instrumento) {
    batches[batchKey] = selection.map((entry) => entry.id);
  }
  const scope = {
    mode: args.docId
      ? "doc"
      : args.instrumento
        ? "instrument"
        : args.limit
          ? "limit"
          : "all",
    limit: args.limit ?? null,
    docId: args.docId ?? null,
    instrumento: args.instrumento ?? null,
    docIds: selection.map((entry) => entry.id),
  };

  if (selection.length === 0) {
    console.error("La selección quedó vacía. Revisá --doc-id/--instrumento.");
    return 1;
  }

  printReport({
    args,
    driveMode,
    drive: driveData,
    plan,
    docs,
    storage,
    analysis,
    selection,
    checkpoint,
    runId,
  });

  if (!args.apply && !args.verifyOnly) {
    console.log("");
    console.log("DRY-RUN: no se escribió en Firestore ni en Storage.");
    return 0;
  }

  if (args.verifyOnly) {
    const migrated = selection.filter((entry) => entry.storagePath);
    const ok = migrated.filter((entry) => entry.action === "skip");
    const drift = migrated.filter((entry) =>
      ["repair", "storage_conflict", "path_drift", "blocked", "adopt"].includes(
        entry.action
      )
    );
    const unverified = migrated.filter((entry) =>
      ["source_missing", "invalid_source"].includes(entry.action)
    );
    const pending = analysis.entries.filter(
      (entry) => entry.driveFileId && !entry.storagePath
    );

    console.log("");
    console.log(
      `Verify-only: ${migrated.length} migrados · ok ${ok.length} · drift ${drift.length} · sin verificar ${unverified.length} · pendientes ${pending.length} (fuera de 3.3)`
    );
    for (const entry of [...drift, ...unverified].slice(0, 50)) {
      console.log(
        `  ${entry.id}: ${entry.action}${
          entry.reason ? ` (${entry.reason})` : ""
        }`
      );
    }

    return drift.length === 0 && unverified.length === 0 && migrated.length > 0
      ? 0
      : 1;
  }

  const checkpointDocs = checkpoint?.docs ?? {};
  const ctx = {
    args,
    db,
    bucket,
    drive,
    driveMode,
    runId,
    scope,
    batches,
    checkpointDocs,
    resume: canResume,
    aborted: false,
    abortReason: null,
    tempDir: mkdtempSync(path.join(os.tmpdir(), "ventolera-partituras-")),
    stats: {
      processed: 0,
      migrated: 0,
      adopted: 0,
      repaired: 0,
      skipped: 0,
      missing: 0,
      sourceMissing: 0,
      failed: 0,
      consecutiveFailures: 0,
      docsWritten: 0,
      objectsUploaded: 0,
    },
  };

  try {
    saveCheckpoint(ctx);
    await ensureBackup(ctx, db);
    await runScope(selection, ctx);
  } finally {
    rmSync(ctx.tempDir, { recursive: true, force: true });
  }

  printSummary(ctx);

  return ctx.aborted || ctx.stats.failed > 0 ? 1 : 0;
}

main()
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    if (error instanceof AbortRun) {
      console.error(error.message);
      process.exitCode = error.exitCode;
    } else {
      console.error("Error en la migración de partituras:", error);
      process.exitCode = 1;
    }
  });
