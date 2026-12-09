export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { requirePermission, requireUser } from "@/lib/serverAuth";
import { isSlug, slugify } from "@/lib/slug";
import {
  MAX_PDF_BYTES,
  PARTITURA_INSTRUMENTOS,
  PDF_MIME,
  STORAGE_BUCKET,
  UPLOAD_URL_TTL_MS,
  buildPartituraPath,
  buildPartituraTempPath,
} from "@/lib/storage";

/**
 * POST /api/partituras/upload-url
 * Autenticado + canWrite(partituras). Emite una URL firmada de subida (10 min)
 * al path temporal `.tmp/{uuid}.pdf` (D-6). Los bytes van directo a Storage:
 * acá solo se valida lo declarado y se firma.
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
  const mimeType = body?.mimeType;
  const sizeBytes = body?.sizeBytes;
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

  if (mimeType !== PDF_MIME) {
    return NextResponse.json(
      { error: "Formato no permitido (PDF)" },
      { status: 400 }
    );
  }

  if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) {
    return NextResponse.json(
      { error: "Tamaño de archivo inválido" },
      { status: 400 }
    );
  }

  if (sizeBytes > MAX_PDF_BYTES) {
    return NextResponse.json(
      { error: "El archivo supera el máximo de 25 MB" },
      { status: 413 }
    );
  }

  try {
    const tempPath = buildPartituraTempPath();
    const storagePath = buildPartituraPath(instrumento, slug);
    const expiresAt = Date.now() + UPLOAD_URL_TTL_MS;

    const [uploadUrl] = await auth.admin
      .storage()
      .bucket(STORAGE_BUCKET)
      .file(tempPath)
      .getSignedUrl({
        version: "v4",
        action: "write",
        expires: expiresAt,
        contentType: PDF_MIME,
      });

    return NextResponse.json({
      uploadUrl,
      tempPath,
      storagePath,
      expiresAt: new Date(expiresAt).toISOString(),
    });
  } catch (err) {
    console.error("Error firmando subida de partitura:", err?.message);
    return NextResponse.json(
      { error: "No se pudo preparar la subida" },
      { status: 500 }
    );
  }
}
