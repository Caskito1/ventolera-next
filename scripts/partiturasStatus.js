// scripts/partiturasStatus.js
//
// Inventario read-only de partituras (Etapa 3.1). No escribe ni borra en
// Firestore, Drive ni Storage: solo lee y genera un reporte + un plan local.
//
// Cruza tres fuentes:
//   1. Firestore `partituras` (documento por tema × instrumento) y `temas`.
//   2. Drive, por las 7 carpetas de `app/api/upload/route.js:12-20`.
//      La clave es `driveFileId`, no el nombre del archivo.
//   3. Storage: `bandas/la-ventolera/partituras/` (excluye `.tmp/`) y el
//      prefijo legado `partituras/`.
//
// Uso:
//   node scripts/partiturasStatus.js --drive-oauth
//   node scripts/partiturasStatus.js --drive-oauth --out ../docs/operacion/partituras-inventario.md
//
// Por defecto es dry-run y escribe:
//   - reporte: ../docs/operacion/partituras-inventario.md
//   - plan:    .state/partituras-plan.json (gitignored)
//
// No acepta `--apply`: es una herramienta de inventario, no de migración.
//
import admin from "firebase-admin";
import { google } from "googleapis";
import dotenv from "dotenv";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { slugify } from "../lib/slug.js";
import { STORAGE_BUCKET } from "../lib/storage.js";

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PARENT = path.resolve(APP, "..");
const DEFAULT_OUT = path.join(
  PARENT,
  "docs",
  "operacion",
  "partituras-inventario.md"
);
const DEFAULT_PLAN = path.join(APP, ".state", "partituras-plan.json");

const FINAL_PREFIX = "bandas/la-ventolera/partituras";
const TEMP_PREFIX = `${FINAL_PREFIX}/.tmp`;
const LEGACY_PREFIX = "partituras";
const MB = 1024 * 1024;
const LARGE_45 = 4.5 * MB;
const LARGE_25 = 25 * MB;

/* Las 7 carpetas del runtime (`app/api/upload/route.js:12-20`). */
const INSTRUMENT_FOLDERS = {
  "saxo-alto": "1QZ8gd1JhOcPdS3uPYNYKFmwjaGzRKvhi",
  "saxo-tenor": "1dMSDqVMR1xmPCsufb4mM57zWHQ-Mh-2Y",
  "saxo-bari": "1CdmFjhg6H1dewxlgADX2T6k6vHMipdFu",
  "trombon": "1HiH2GyBS4-NLFrxO5dW79Xxd53zO_czB",
  "trompeta-01": "1oi9te5K25jn9E4Y_UsF_qIZRb3wub5dY",
  "trompeta-02": "1yq4esUpgeesqc2VQgLkrcCTUKjKD96SF",
  "tuba": "1TNm8cuKErsg4aRKRdyc1WV9qPOYLys9l",
};

function parseArgs(argv) {
  const args = {
    driveOauth: false,
    out: DEFAULT_OUT,
    plan: DEFAULT_PLAN,
    apply: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--drive-oauth") args.driveOauth = true;
    else if (arg === "--out") args.out = argv[(i += 1)] ?? args.out;
    else if (arg === "--plan") args.plan = argv[(i += 1)] ?? args.plan;
    else if (arg === "--apply") args.apply = true;
  }

  return args;
}

const formatMb = (bytes) =>
  Number.isFinite(bytes) && bytes > 0
    ? `${(bytes / MB).toFixed(1)} MB`
    : "—";

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().slice(0, 10);
}

function cell(value, maxLength = 160) {
  const text = String(value ?? "—").replace(/\|/g, "\\|").replace(/\s+/g, " ");
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function storageMd5Hex(md5Hash) {
  if (!md5Hash) return null;
  return Buffer.from(String(md5Hash), "base64").toString("hex");
}

function compareHash(driveFile, storageObject) {
  const source = driveFile?.md5Checksum
    ? String(driveFile.md5Checksum).toLowerCase()
    : null;
  const target = storageMd5Hex(storageObject?.md5Hash);

  if (source && target) return source === target;
  if (driveFile?.sizeBytes && storageObject?.sizeBytes) {
    return driveFile.sizeBytes === storageObject.sizeBytes;
  }
  return null;
}

function expectedPathFor(partitura) {
  const suffix = `-${partitura.instrumento}`;
  const temaSlug =
    partitura.id?.endsWith(suffix) && partitura.id.length > suffix.length
      ? partitura.id.slice(0, -suffix.length)
      : slugify(partitura.tema);

  return `${FINAL_PREFIX}/${partitura.instrumento}/${temaSlug}.pdf`;
}

function nameAnomalies(name) {
  const value = String(name ?? "");
  const reasons = [];

  if (!/\.pdf$/i.test(value)) reasons.push("sin .pdf");
  if (/\.pdf\.pdf$/i.test(value)) reasons.push("doble .pdf");
  if (/\.pdf$/i.test(value) && !/\.pdf$/.test(value)) {
    reasons.push("extensión no minúscula");
  }
  if (/[#?]/.test(value)) reasons.push("carácter #/?");
  if (/^\s|\s$|\s{2,}/.test(value)) reasons.push("espacios");
  if (/[^\x00-\x7F]/.test(value)) reasons.push("no ASCII");
  if (value.length > 200) reasons.push(">200 caracteres");

  return reasons;
}

function buildDriveClient(mode) {
  if (mode === "oauth") {
    const {
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET,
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
      throw new Error(
        `Faltan variables para --drive-oauth: ${missing.join(", ")}`
      );
    }

    const oauth2Client = new google.auth.OAuth2(
      GOOGLE_CLIENT_ID,
      GOOGLE_CLIENT_SECRET
    );
    oauth2Client.setCredentials({ refresh_token: GOOGLE_REFRESH_TOKEN });

    return google.drive({ version: "v3", auth: oauth2Client });
  }

  const auth = new google.auth.GoogleAuth({
    keyFile: path.join(APP, "serviceAccountKey.json"),
    scopes: ["https://www.googleapis.com/auth/drive.readonly"],
  });

  return google.drive({ version: "v3", auth });
}

async function listFolder(drive, folderId) {
  const files = [];
  let pageToken;

  do {
    const response = await drive.files.list({
      q: `'${folderId}' in parents and trashed=false`,
      fields:
        "nextPageToken,files(id,name,size,md5Checksum,mimeType,parents,modifiedTime)",
      pageSize: 1000,
      pageToken,
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });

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
      await drive.files.get({
        fileId: folderId,
        fields: "id,name",
        supportsAllDrives: true,
      });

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
            md5Checksum: file.md5Checksum ?? null,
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

async function loadFirestore() {
  const db = admin.firestore();
  const [partiturasSnap, temasSnap] = await Promise.all([
    db.collection("partituras").get(),
    db.collection("temas").get(),
  ]);

  const partituras = partiturasSnap.docs.map((doc) => ({
    ...doc.data(),
    id: doc.id,
  }));

  const temas = new Map(
    temasSnap.docs.map((doc) => [doc.id, doc.data() ?? {}])
  );

  return { partituras, temas };
}

async function listStorage(prefix, { excludeTemp = false } = {}) {
  const bucket = admin.storage().bucket(STORAGE_BUCKET);
  const [files] = await bucket.getFiles({ prefix });
  const objects = new Map();

  for (const file of files) {
    if (excludeTemp && file.name.startsWith(`${TEMP_PREFIX}/`)) continue;

    const [metadata] = await file.getMetadata();
    objects.set(file.name, {
      name: file.name,
      sizeBytes: Number(metadata?.size) || 0,
      md5Hash: metadata?.md5Hash ?? null,
      contentType: metadata?.contentType ?? null,
      updated: metadata?.updated ?? null,
      generation: metadata?.generation ?? null,
    });
  }

  return objects;
}

function analyze({ partituras, temas, drive, storageFinal, storageLegacy }) {
  const docsWithDriveId = partituras.filter((doc) => doc.driveFileId);
  const docsWithoutDriveId = partituras.filter((doc) => !doc.driveFileId);

  const docsByFileId = new Map();
  for (const doc of docsWithDriveId) {
    const list = docsByFileId.get(doc.driveFileId) ?? [];
    list.push(doc);
    docsByFileId.set(doc.driveFileId, list);
  }

  const duplicateGroups = [...docsByFileId.entries()]
    .filter(([, docs]) => docs.length > 1)
    .map(([fileId, docs]) => ({ fileId, docs }));

  const pathGroups = new Map();
  for (const doc of partituras) {
    const expectedPath = expectedPathFor(doc);
    const list = pathGroups.get(expectedPath) ?? [];
    list.push(doc);
    pathGroups.set(expectedPath, list);
  }

  const collisions = [...pathGroups.entries()]
    .filter(([, docs]) => docs.length > 1)
    .map(([path, docs]) => ({ path, docs }));

  const referenced = new Set(docsWithDriveId.map((doc) => doc.driveFileId));
  const orphans = [...drive.byId.values()].filter(
    (file) => !referenced.has(file.id)
  );

  const entries = partituras.map((doc) => {
    const expectedPath = expectedPathFor(doc);
    const driveFile = doc.driveFileId
      ? drive.byId.get(doc.driveFileId) ?? null
      : null;
    const targetPath = doc.storagePath || expectedPath;
    const storageObject = storageFinal.get(targetPath) ?? null;
    const cases = [];
    const isKnownInstrument = Boolean(INSTRUMENT_FOLDERS[doc.instrumento]);
    const expectedId = `${slugify(doc.tema)}-${doc.instrumento}`;
    const temaSlug = slugify(doc.tema);
    const hashMatch = driveFile ? compareHash(driveFile, storageObject) : null;

    if (!doc.driveFileId) cases.push("B");
    else if (!driveFile) cases.push("C");

    if (docsByFileId.get(doc.driveFileId)?.length > 1) cases.push("D");

    if (
      driveFile &&
      !driveFile.folders.has(doc.instrumento) &&
      isKnownInstrument
    ) {
      cases.push("F");
    }

    if (pathGroups.get(expectedPath)?.length > 1) cases.push("G");

    if (storageObject) cases.push("H");

    if (
      driveFile &&
      (driveFile.sizeBytes <= 0 || driveFile.mimeType !== "application/pdf")
    ) {
      cases.push("I");
    }

    if (driveFile && driveFile.sizeBytes > LARGE_45) cases.push("J");

    if (driveFile && nameAnomalies(driveFile.name).length > 0) cases.push("K");

    if (doc.id !== expectedId) cases.push("L");

    if (!temas.has(temaSlug)) cases.push("M");

    if (!isKnownInstrument) cases.push("invalid_instrument");

    let action;

    if (collisions.length > 0) action = "path_collision";
    else if (!doc.driveFileId) action = "missing";
    else if (!driveFile) action = "source_missing";
    else if (!isKnownInstrument) action = "blocked";
    else if (driveFile.sizeBytes <= 0 || driveFile.mimeType !== "application/pdf") {
      action = "invalid_source";
    } else if (doc.storagePath && !storageObject) {
      action = "repair";
    } else if (doc.storagePath && storageObject) {
      action =
        hashMatch === false
          ? "storage_conflict"
          : hashMatch === true
            ? "already_migrated"
            : "already_migrated_unverified";
    } else if (storageObject) {
      action =
        hashMatch === false
          ? "storage_conflict"
          : hashMatch === true
            ? "adopt"
            : "adopt_unverified";
    } else {
      action = "migrate";
    }

    return {
      id: doc.id,
      tema: doc.tema ?? null,
      disco: doc.disco ?? null,
      instrumento: doc.instrumento ?? null,
      driveFileId: doc.driveFileId ?? null,
      driveUrl: doc.driveUrl ?? null,
      storagePath: doc.storagePath ?? null,
      version: doc.version ?? null,
      expectedPath,
      path: expectedPath,
      targetPath,
      cases,
      action,
      hashVerified: hashMatch,
      drive: driveFile
        ? {
            name: driveFile.name,
            sizeBytes: driveFile.sizeBytes,
            md5Checksum: driveFile.md5Checksum,
            mimeType: driveFile.mimeType,
            modifiedTime: driveFile.modifiedTime,
            folders: [...driveFile.folders],
          }
        : null,
      storage: storageObject
        ? {
            sizeBytes: storageObject.sizeBytes,
            md5Hash: storageObject.md5Hash,
            contentType: storageObject.contentType,
            updated: storageObject.updated,
          }
        : null,
    };
  });

  const byAction = (name) => entries.filter((entry) => entry.action === name);
  const byCase = (name) => entries.filter((entry) => entry.cases.includes(name));

  const sourceVisible = entries.filter(
    (entry) => entry.driveFileId && entry.drive
  );
  const sourceMissing = entries.filter(
    (entry) => entry.driveFileId && !entry.drive
  );
  const invalidSources = entries.filter((entry) => entry.cases.includes("I"));

  const large45 = [...drive.byId.values()]
    .filter((file) => file.sizeBytes > LARGE_45)
    .sort((a, b) => b.sizeBytes - a.sizeBytes);
  const large25 = large45.filter((file) => file.sizeBytes > LARGE_25);

  const anomalousNames = [...drive.byId.values()]
    .map((file) => ({ file, reasons: nameAnomalies(file.name) }))
    .filter((item) => item.reasons.length > 0);

  const totalBytes = [...drive.byId.values()].reduce(
    (sum, file) => sum + file.sizeBytes,
    0
  );
  const maxFile = [...drive.byId.values()].sort(
    (a, b) => b.sizeBytes - a.sizeBytes
  )[0] ?? null;

  const duplicateNames = new Map();
  for (const file of drive.byId.values()) {
    for (const instrumento of file.folders) {
      const key = `${instrumento}/${file.name}`;
      const list = duplicateNames.get(key) ?? [];
      list.push(file.id);
      duplicateNames.set(key, list);
    }
  }
  const duplicateNameGroups = [...duplicateNames.entries()].filter(
    ([, ids]) => ids.length > 1
  );

  return {
    entries,
    counts: {
      totalDocs: partituras.length,
      withDriveFileId: docsWithDriveId.length,
      withoutDriveFileId: docsWithoutDriveId.length,
      sourceVisible: sourceVisible.length,
      sourceMissing: sourceMissing.length,
      invalidSources: invalidSources.length,
      duplicateFileIds: duplicateGroups.length,
      duplicateDocs: duplicateGroups.reduce(
        (sum, group) => sum + group.docs.length,
        0
      ),
      collisions: collisions.length,
      storageFinalObjects: storageFinal.size,
      storageLegacyObjects: storageLegacy.size,
      docsWithStoragePath: entries.filter((entry) => entry.storagePath).length,
      migrate: byAction("migrate").length,
      adopt: byAction("adopt").length + byAction("adopt_unverified").length,
      alreadyMigrated:
        byAction("already_migrated").length +
        byAction("already_migrated_unverified").length,
      repair: byAction("repair").length,
      storageConflict: byAction("storage_conflict").length,
      missing: byAction("missing").length,
      sourceMissingAction: byAction("source_missing").length,
      invalidSourceAction: byAction("invalid_source").length,
      blocked: byAction("blocked").length,
      maxBytes: maxFile?.sizeBytes ?? 0,
      maxName: maxFile?.name ?? null,
      totalBytes,
      large45: large45.length,
      large25: large25.length,
      anomalousNames: anomalousNames.length,
      duplicateNameGroups: duplicateNameGroups.length,
      foldersVisible: drive.folders.filter((folder) => folder.visible).length,
    },
    cases: {
      B: byCase("B"),
      C: byCase("C"),
      D: duplicateGroups,
      F: byCase("F"),
      G: collisions,
      H: byCase("H"),
      I: invalidSources,
      J: large45,
      J25: large25,
      K: anomalousNames,
      L: byCase("L"),
      M: byCase("M"),
      E: orphans,
      duplicateNames: duplicateNameGroups,
    },
    folders: drive.folders,
    legacyObjects: [...storageLegacy.values()],
  };
}

function buildReport({ analysis, credentialMode }) {
  const { counts, cases, folders, entries, legacyObjects } = analysis;
  const lines = [];

  lines.push("# Inventario de partituras — Etapa 3.1");
  lines.push("");
  lines.push(
    `Generado: ${new Date().toISOString()} · Read-only · Credencial Drive: **${credentialMode}**`
  );
  lines.push("");
  lines.push(
    "Fuente: Firestore `partituras` + `temas`, Drive por las 7 carpetas de `app/api/upload/route.js:12-20` (clave `driveFileId`) y Storage (`bandas/la-ventolera/partituras/`, sin `.tmp/`, + prefijo legado `partituras/`)."
  );
  lines.push("");
  lines.push("## Resumen");
  lines.push("");
  lines.push(
    `- Documentos: **${counts.totalDocs}** · con \`driveFileId\`: **${counts.withDriveFileId}** · sin: **${counts.withoutDriveFileId}**`
  );
  lines.push(
    `- Fuente: visible **${counts.sourceVisible}** · faltante **${counts.sourceMissing}** · inválida **${counts.invalidSources}**`
  );
  lines.push(
    `- Duplicados de fuente: **${counts.duplicateFileIds}** grupos / **${counts.duplicateDocs}** docs`
  );
  lines.push(`- Colisiones de path: **${counts.collisions}**`);
  lines.push(
    `- Storage: objetos finales **${counts.storageFinalObjects}** · legado \`partituras/\` **${counts.storageLegacyObjects}** · docs con \`storagePath\`: **${counts.docsWithStoragePath}**`
  );
  lines.push(
    `- Acciones: migrar **${counts.migrate}** · adoptar **${counts.adopt}** · ya migrados **${counts.alreadyMigrated}** · reparar **${counts.repair}** · conflicto **${counts.storageConflict}** · sin PDF **${counts.missing}** · fuente faltante **${counts.sourceMissingAction}** · fuente inválida **${counts.invalidSourceAction}**`
  );
  lines.push(
    `- Tamaño de los PDFs visibles: total **${formatMb(
      counts.totalBytes
    )}** · máximo **${formatMb(counts.maxBytes)}** (${cell(
      counts.maxName
    )}) · >4,5 MB: **${counts.large45}** · >25 MB: **${counts.large25}**`
  );
  lines.push(
    `- Carpetas visibles: **${counts.foldersVisible}/7** · nombres anómalos: **${counts.anomalousNames}** · nombres duplicados por carpeta: **${counts.duplicateNameGroups}**`
  );
  lines.push("");
  lines.push("## Carpetas de Drive");
  lines.push("");
  lines.push("| Instrumento | Visible | Archivos | Error |");
  lines.push("| --- | --- | --- | --- |");
  for (const folder of folders) {
    lines.push(
      `| ${folder.instrumento} | ${folder.visible ? "sí" : "**no**"} | ${folder.fileCount} | ${cell(folder.error ?? "—", 80)} |`
    );
  }
  lines.push("");

  const addDocTable = (title, note, docs, columns) => {
    lines.push(`### ${title} (${docs.length})`);
    lines.push("");
    if (note) {
      lines.push(note);
      lines.push("");
    }
    if (docs.length === 0) {
      lines.push("Sin casos.");
      lines.push("");
      return;
    }
    lines.push(`| ${columns.join(" | ")} |`);
    lines.push(`| ${columns.map(() => "---").join(" | ")} |`);
    for (const doc of docs) {
      lines.push(
        `| ${columns
          .map((column) => cell(doc[column] ?? "—"))
          .join(" | ")} |`
      );
    }
    lines.push("");
  };

  lines.push("## A. Migrables");
  lines.push("");
  lines.push(
    `**${counts.migrate}** documentos con fuente visible y sin objeto en el path esperado.`
  );
  lines.push("");
  const byInstrument = new Map();
  for (const entry of entries.filter((item) => item.action === "migrate")) {
    byInstrument.set(
      entry.instrumento,
      (byInstrument.get(entry.instrumento) ?? 0) + 1
    );
  }
  if (byInstrument.size > 0) {
    lines.push("| Instrumento | Migrables |");
    lines.push("| --- | --- |");
    for (const [instrumento, total] of [...byInstrument.entries()].sort()) {
      lines.push(`| ${instrumento} | ${total} |`);
    }
    lines.push("");
  }

  addDocTable(
    "B. Sin PDF",
    "Documentos sin `driveFileId`. No se crea ni se inventa ningún archivo.",
    cases.B,
    ["id", "tema", "instrumento", "driveFileId", "storagePath"]
  );

  addDocTable(
    "C. Fuente faltante",
    "El documento tiene `driveFileId` pero el archivo no está visible en Drive.",
    cases.C,
    ["id", "tema", "instrumento", "driveFileId"]
  );

  lines.push(`### D. Duplicado de fuente (${cases.D.length} grupos)`);
  lines.push("");
  lines.push(
    "El mismo `driveFileId` aparece en más de un documento. No se deduplica: se reporta."
  );
  lines.push("");
  if (cases.D.length === 0) {
    lines.push("Sin casos.");
    lines.push("");
  } else {
    lines.push("| driveFileId | Documentos |");
    lines.push("| --- | --- |");
    for (const group of cases.D) {
      lines.push(
        `| ${cell(group.fileId)} | ${group.docs.map((doc) => doc.id).join(", ")} |`
      );
    }
    lines.push("");
  }

  lines.push(`### G. Colisión de path (${cases.G.length})`);
  lines.push("");
  lines.push(
    "Dos documentos resuelven al mismo path de Storage. Debe ser 0; si hay colisiones, el script aborta sin escribir."
  );
  lines.push("");
  if (cases.G.length === 0) {
    lines.push("Sin casos.");
    lines.push("");
  } else {
    lines.push("| Path | Documentos |");
    lines.push("| --- | --- |");
    for (const collision of cases.G) {
      lines.push(
        `| ${cell(collision.path)} | ${collision.docs
          .map((doc) => doc.id)
          .join(", ")} |`
      );
    }
    lines.push("");
  }

  lines.push(`### H. Objeto ya existente en Storage (${cases.H.length})`);
  lines.push("");
  lines.push(
    "El path esperado ya tiene un objeto. Si el hash coincide con Drive es adoptable; si no, es conflicto."
  );
  lines.push("");
  if (cases.H.length === 0) {
    lines.push("Sin casos.");
    lines.push("");
  } else {
    lines.push(
      "| Documento | Path | Hash | Tamaño Drive | Tamaño Storage | Acción |"
    );
    lines.push("| --- | --- | --- | --- | --- | --- |");
    for (const entry of cases.H) {
      lines.push(
        `| ${cell(entry.id)} | ${cell(entry.targetPath)} | ${
          entry.hashVerified === null
            ? "sin verificar"
            : entry.hashVerified
              ? "coincide"
              : "**difiere**"
        } | ${formatMb(entry.drive?.sizeBytes)} | ${formatMb(
          entry.storage?.sizeBytes
        )} | ${entry.action} |`
      );
    }
    lines.push("");
  }

  addDocTable(
    "L. Doc ID vs tema",
    "El doc ID no es `slugify(tema)-instrumento`. El path usa `slugify(tema)` (o el doc ID sin el sufijo del instrumento); el doc se escribe por `doc.id`. El alta nueva puede crear otro doc (comportamiento actual).",
    cases.L,
    ["id", "tema", "instrumento", "expectedPath"]
  );

  addDocTable(
    "M. Tema faltante",
    "El slug del tema de la partitura no existe en `temas`.",
    cases.M,
    ["id", "tema", "instrumento"]
  );

  addDocTable(
    "F. Carpeta inconsistente",
    "El archivo está en una carpeta de instrumento distinta a la del documento.",
    cases.F,
    ["id", "tema", "instrumento", "driveFileId"]
  );

  addDocTable(
    "I. Fuente inválida",
    "Tamaño 0, MIME distinto de PDF o archivo no-PDF. No se descargan bytes: la corrupción interna no se verifica.",
    cases.I,
    ["id", "tema", "instrumento", "driveFileId"]
  );

  lines.push(`### J. PDFs >4,5 MB (${cases.J.length})`);
  lines.push("");
  if (cases.J.length === 0) {
    lines.push("Sin casos.");
    lines.push("");
  } else {
    lines.push("| Archivo | Tamaño | Carpetas |");
    lines.push("| --- | --- | --- |");
    for (const file of cases.J) {
      lines.push(
        `| ${cell(file.name)} | ${formatMb(file.sizeBytes)} | ${[
          ...file.folders,
        ].join(", ")} |`
      );
    }
    lines.push("");
  }

  lines.push(`### J2. PDFs >25 MB (${cases.J25.length})`);
  lines.push("");
  if (cases.J25.length === 0) {
    lines.push("Sin casos.");
    lines.push("");
  } else {
    lines.push("| Archivo | Tamaño | Carpetas |");
    lines.push("| --- | --- | --- |");
    for (const file of cases.J25) {
      lines.push(
        `| ${cell(file.name)} | ${formatMb(file.sizeBytes)} | ${[
          ...file.folders,
        ].join(", ")} |`
      );
    }
    lines.push("");
  }

  lines.push(`### K. Nombres anómalos (${cases.K.length})`);
  lines.push("");
  lines.push(
    "El nombre no define el path (sale del doc ID/slug), pero se reporta: sin `.pdf`, doble extensión, mayúsculas, `#`/`?`, espacios, no ASCII o >200 caracteres."
  );
  lines.push("");
  if (cases.K.length === 0) {
    lines.push("Sin casos.");
    lines.push("");
  } else {
    lines.push("| Archivo | Motivos | Carpetas |");
    lines.push("| --- | --- | --- |");
    for (const item of cases.K) {
      lines.push(
        `| ${cell(item.file.name)} | ${item.reasons.join(", ")} | ${[
          ...item.file.folders,
        ].join(", ")} |`
      );
    }
    lines.push("");
  }

  lines.push(`### E. Huérfanos de Drive (${cases.E.length})`);
  lines.push("");
  lines.push(
    "Archivos en las 7 carpetas que ningún documento referencia por `driveFileId`."
  );
  lines.push("");
  if (cases.E.length === 0) {
    lines.push("Sin casos.");
    lines.push("");
  } else {
    lines.push("| Archivo | Tamaño | Carpetas |");
    lines.push("| --- | --- | --- |");
    for (const file of cases.E) {
      lines.push(
        `| ${cell(file.name)} | ${formatMb(file.sizeBytes)} | ${[
          ...file.folders,
        ].join(", ")} |`
      );
    }
    lines.push("");
  }

  lines.push(`### Nombres duplicados por carpeta (${cases.duplicateNames.length})`);
  lines.push("");
  if (cases.duplicateNames.length === 0) {
    lines.push("Sin casos.");
    lines.push("");
  } else {
    lines.push("| Carpeta / nombre | IDs |");
    lines.push("| --- | --- |");
    for (const [key, ids] of cases.duplicateNames) {
      lines.push(`| ${cell(key)} | ${ids.join(", ")} |`);
    }
    lines.push("");
  }

  lines.push(`### Objetos legado en Storage \`partituras/\` (${legacyObjects.length})`);
  lines.push("");
  lines.push(
    "Objetos del prefijo viejo de `scripts/uploadToStorage.js`. No se borran; se inventarían."
  );
  lines.push("");
  if (legacyObjects.length === 0) {
    lines.push("Sin objetos.");
    lines.push("");
  } else {
    lines.push("| Objeto | Tamaño | Actualizado |");
    lines.push("| --- | --- | --- |");
    for (const object of legacyObjects) {
      lines.push(
        `| ${cell(object.name)} | ${formatMb(object.sizeBytes)} | ${formatDate(
          object.updated
        )} |`
      );
    }
    lines.push("");
  }

  lines.push("## Criterios");
  lines.push("");
  lines.push(
    "- Read-only: no se escribió ni se borró nada en Firestore, Drive ni Storage."
  );
  lines.push(
    "- No se descargaron bytes: la corrupción interna de un PDF no se verifica en 3.1."
  );
  lines.push(
    "- `.tmp/` se excluye del conteo de objetos finales; si existe, se reporta aparte en el plan."
  );
  lines.push(
    "- Un archivo en la papelera se trata como fuente faltante (C), porque el listado usa `trashed=false`."
  );
  lines.push(
    "- El nombre del archivo no define el path: el path sale del doc ID (o de `slugify(tema)` si el doc ID no cierra con `-instrumento`)."
  );
  lines.push("");

  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.apply) {
    console.error(
      "partiturasStatus es read-only: no acepta --apply. Para migrar, usar la subetapa 3.3."
    );
    process.exit(1);
  }

  if (args.driveOauth) {
    dotenv.config({ path: path.join(APP, ".env.local"), quiet: true });
  }

  const credentialMode = args.driveOauth ? "oauth (refresh_token)" : "service account";

  const serviceAccount = JSON.parse(
    readFileSync(path.join(APP, "serviceAccountKey.json"), "utf-8")
  );
  admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
    storageBucket: STORAGE_BUCKET,
  });

  const drive = buildDriveClient(args.driveOauth ? "oauth" : "service_account");

  const { partituras, temas } = await loadFirestore();
  const driveInfo = await inspectDrive(drive);

  const docsWithDriveId = partituras.filter((doc) => doc.driveFileId).length;
  const visibleFolders = driveInfo.folders.filter((folder) => folder.visible);

  console.log(
    `Credencial Drive: ${credentialMode} · carpetas visibles: ${visibleFolders.length}/7`
  );

  if (visibleFolders.length < 7) {
    console.error("No se ven las 7 carpetas de Drive. No se escribe nada.");
    for (const folder of driveInfo.folders.filter((item) => !item.visible)) {
      console.error(`  - ${folder.instrumento}: ${folder.error}`);
    }
    process.exit(2);
  }

  if (driveInfo.byId.size === 0 && docsWithDriveId > 0) {
    console.error(
      "La credencial ve las carpetas pero 0 archivos, y hay documentos con driveFileId. No se escribe nada."
    );
    process.exit(2);
  }

  const storageFinal = await listStorage(FINAL_PREFIX, { excludeTemp: true });
  const storageLegacy = await listStorage(LEGACY_PREFIX);

  const analysis = analyze({
    partituras,
    temas,
    drive: driveInfo,
    storageFinal,
    storageLegacy,
  });

  if (analysis.counts.collisions > 0) {
    console.error(
      `Hay ${analysis.counts.collisions} colisión(es) de path. No se escribe nada.`
    );
    for (const collision of analysis.cases.G) {
      console.error(
        `  - ${collision.path}: ${collision.docs.map((doc) => doc.id).join(", ")}`
      );
    }
    process.exit(2);
  }

  const report = buildReport({ analysis, credentialMode });
  const outPath = path.resolve(APP, args.out);
  const planPath = path.resolve(APP, args.plan);

  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, report, "utf-8");

  mkdirSync(path.dirname(planPath), { recursive: true });
  writeFileSync(
    planPath,
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        credentialMode,
        folders: driveInfo.folders,
        counts: analysis.counts,
        collisions: analysis.cases.G.map((collision) => ({
          path: collision.path,
          docs: collision.docs.map((doc) => doc.id),
        })),
        orphans: analysis.cases.E.map((file) => ({
          id: file.id,
          name: file.name,
          sizeBytes: file.sizeBytes,
          folders: [...file.folders],
        })),
        legacyObjects: analysis.legacyObjects,
        docs: analysis.entries,
      },
      null,
      2
    ),
    "utf-8"
  );

  console.log(
    `Docs: ${analysis.counts.totalDocs} · con driveFileId: ${analysis.counts.withDriveFileId} · sin: ${analysis.counts.withoutDriveFileId}`
  );
  console.log(
    `Fuente: visible ${analysis.counts.sourceVisible} · faltante ${analysis.counts.sourceMissing} · inválida ${analysis.counts.invalidSources}`
  );
  console.log(
    `Colisiones: ${analysis.counts.collisions} · duplicados: ${analysis.counts.duplicateFileIds} grupos · Storage final: ${analysis.counts.storageFinalObjects} · legado: ${analysis.counts.storageLegacyObjects}`
  );
  console.log(
    `Tamaño: máximo ${formatMb(analysis.counts.maxBytes)} · >4,5 MB: ${analysis.counts.large45} · >25 MB: ${analysis.counts.large25}`
  );
  console.log(`Reporte: ${outPath}`);
  console.log(`Plan: ${planPath}`);
}

main().catch((error) => {
  console.error("Error generando el inventario de partituras:", error);
  process.exit(1);
});
