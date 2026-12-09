export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { requirePermission, requireUser } from "@/lib/serverAuth";
import { isSlug, slugify } from "@/lib/slug";
import {
  MAX_PDF_BYTES,
  PARTITURA_INSTRUMENTOS,
  PDF_MIME,
  STORAGE_BUCKET,
  buildPartituraPath,
  isPartituraTempPath,
} from "@/lib/storage";

/** `originalName` es solo trazabilidad: se recorta y se limpian controles. */
function sanitizeOriginalName(value) {
  if (typeof value !== "string") return null;
  const clean = value
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 200);
  return clean || null;
}

/** `md5Hash` de Storage viene en base64; el doc guarda hex. */
function md5Hex(base64) {
  if (typeof base64 !== "string" || !base64) return null;
  return Buffer.from(base64, "base64").toString("hex");
}

/**
 * POST /api/partituras/finalize
 * Autenticado + canWrite(partituras). Valida el PDF temporal (MIME, tamaño y
 * magic bytes `%PDF-`), lo copia server-side al path final, verifica tamaño y
 * MD5, y recién entonces escribe `partituras` + upsert de `temas` y borra el
 * temporal. Un archivo inválido se descarta en `.tmp/` y nunca pisa el PDF
 * vigente (D-6).
 */
export async function POST(req) {
  const auth = await requireUser(req);
  if (auth.response) return auth.response;

  const permission = await requirePermission(
    auth.admin,
    auth.uid,
    "partituras",
    "write"
  );
  if (permission.response) return permission.response;

  let body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Payload inválido" }, { status: 400 });
  }

  const tema = typeof body?.tema === "string" ? body.tema.trim() : "";
  const instrumento = body?.instrumento;
  const tempPath = body?.tempPath;
  const disco = typeof body?.disco === "string" ? body.disco.trim() : "";
  const originalName = sanitizeOriginalName(body?.originalName);
  const slug = slugify(tema);

  if (!isSlug(slug)) {
    return NextResponse.json({ error: "Tema inválido" }, { status: 400 });
  }

  if (!PARTITURA_INSTRUMENTOS.includes(instrumento)) {
    return NextResponse.json(
      { error: "Instrumento inválido" },
      { status: 400 }
    );
  }

  if (!isPartituraTempPath(tempPath)) {
    return NextResponse.json({ error: "Path inválido" }, { status: 400 });
  }

  const db = auth.admin.firestore();
  const bucket = auth.admin.storage().bucket(STORAGE_BUCKET);
  const tempFile = bucket.file(tempPath);
  const storagePath = buildPartituraPath(instrumento, slug);
  const finalFile = bucket.file(storagePath);

  const discardTemp = async () => {
    await tempFile.delete().catch(() => {});
  };

  try {
    // Metadata real del temporal: es la fuente autoritativa de MIME y tamaño.
    const [metadata] = await tempFile.getMetadata();
    const contentType = metadata?.contentType;
    const sizeBytes = Number(metadata?.size) || 0;

    if (contentType !== PDF_MIME) {
      await discardTemp();
      return NextResponse.json(
        { error: "El archivo subido no es un PDF" },
        { status: 400 }
      );
    }

    if (sizeBytes <= 0 || sizeBytes > MAX_PDF_BYTES) {
      await discardTemp();
      return NextResponse.json(
        { error: "El archivo subido no es válido" },
        { status: 400 }
      );
    }

    // Magic bytes obligatorios (D-6): un archivo renombrado a .pdf no pasa.
    const [head] = await tempFile.download({ start: 0, end: 4 });

    if (head.toString("latin1") !== "%PDF-") {
      await discardTemp();
      return NextResponse.json(
        { error: "El archivo subido no es un PDF válido" },
        { status: 400 }
      );
    }

    const checksumMd5 = md5Hex(metadata?.md5Hash);

    if (!checksumMd5) {
      await discardTemp();
      return NextResponse.json(
        { error: "El archivo subido no es válido" },
        { status: 400 }
      );
    }

    // Copia server-side: los bytes no pasan por la Function.
    await tempFile.copy(finalFile, { contentType: PDF_MIME });

    const [finalMetadata] = await finalFile.getMetadata();

    if (
      Number(finalMetadata?.size) !== sizeBytes ||
      finalMetadata?.md5Hash !== metadata?.md5Hash
    ) {
      // El temporal queda para reintentar; el doc todavía no se tocó.
      return NextResponse.json(
        { error: "No se pudo verificar el archivo" },
        { status: 500 }
      );
    }

    const partituraId = `${slug}-${instrumento}`;
    const partituraRef = db.collection("partituras").doc(partituraId);
    const partituraSnap = await partituraRef.get();
    const existing = partituraSnap.exists ? partituraSnap.data() : null;

    let version;
    if (existing?.storagePath) {
      const current = Number.isInteger(existing.version) ? existing.version : 1;
      const sameBytes =
        existing.storagePath === storagePath &&
        existing.checksumMd5 === checksumMd5;
      version = sameBytes ? current : current + 1;
    } else {
      version = 1;
    }

    const now = new Date().toISOString();

    await partituraRef.set(
      {
        id: partituraId,
        tema,
        disco: disco || existing?.disco || "Sin Disco",
        instrumento,
        storagePath,
        mimeType: contentType,
        sizeBytes,
        version,
        checksumMd5,
        updatedAt: now,
        updatedBy: auth.uid,
        originalName: originalName ?? existing?.originalName ?? null,
        createdAt: existing?.createdAt ?? now,
      },
      { merge: true }
    );

    // Upsert del tema: preserva `audio` y no resetea `disco` (merge).
    const temaRef = db.collection("temas").doc(slug);
    const temaSnap = await temaRef.get();
    const existingTema = temaSnap.exists ? temaSnap.data() : null;

    await temaRef.set(
      {
        tema,
        disco: existingTema?.disco ?? (disco || "Sin Disco"),
        updatedAt: now,
      },
      { merge: true }
    );

    // El temporal se borra DESPUÉS de escribir; si falla, no rompe el alta.
    await discardTemp();

    return NextResponse.json({
      ok: true,
      partituraId,
      version,
      storagePath,
    });
  } catch (err) {
    // Objeto inexistente, credenciales o Storage no disponible.
    const notFound =
      err?.code === 404 ||
      String(err?.message || "").includes("No such object");

    console.error("Error finalizando partitura:", err?.message);

    return NextResponse.json(
      {
        error: notFound
          ? "El archivo no está en Storage"
          : "No se pudo guardar la partitura",
      },
      { status: notFound ? 404 : 500 }
    );
  }
}
