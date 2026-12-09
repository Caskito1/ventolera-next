export const runtime = "nodejs";

import { NextResponse } from "next/server";
import { requirePermission, requireUser } from "@/lib/serverAuth";
import { slugify } from "@/lib/slug";
import { PARTITURA_READ_URL_TTL_MS, STORAGE_BUCKET } from "@/lib/storage";

/**
 * GET /api/partituras/url?partituraId=<id>[&download=1]
 * Autenticado + canRead(partituras). Devuelve una URL firmada de lectura
 * (10 min) para el PDF de la partitura. El path sale del documento
 * (`storagePath`), nunca se arma acá. El camino de recibos (`/api/downloadpdf`)
 * no se toca.
 *
 * Con `download=1` la firma incluye un `attachment` con nombre canónico
 * `{temaSlug}-{instrumento}.pdf` (ASCII, sin acentos ni comillas).
 */
export async function GET(req) {
  const auth = await requireUser(req);
  if (auth.response) return auth.response;

  const permission = await requirePermission(
    auth.admin,
    auth.uid,
    "partituras",
    "read"
  );
  if (permission.response) return permission.response;

  const { searchParams } = new URL(req.url);
  const partituraId = searchParams.get("partituraId");
  const download = searchParams.get("download") === "1";

  if (
    typeof partituraId !== "string" ||
    !partituraId ||
    partituraId.length > 200 ||
    partituraId.includes("/")
  ) {
    return NextResponse.json({ error: "Partitura inválida" }, { status: 400 });
  }

  try {
    const snap = await auth.admin
      .firestore()
      .collection("partituras")
      .doc(partituraId)
      .get();

    const partitura = snap.exists ? snap.data() : null;

    const canManage = ["write", "admin"].includes(permission.permission);
    const subroles = permission.userData?.subrol ?? [];

    if (
      partitura &&
      !canManage &&
      !subroles.includes(partitura.instrumento)
    ) {
      return NextResponse.json({ error: "Sin permiso" }, { status: 403 });
    }

    if (!partitura?.storagePath) {
      return NextResponse.json(
        { error: "Esta partitura no tiene PDF" },
        { status: 404 }
      );
    }

    const instrumento = partitura.instrumento;
    const suffix = `-${instrumento}`;
    const temaSlug =
      partituraId.endsWith(suffix) && partituraId.length > suffix.length
        ? partituraId.slice(0, -suffix.length)
        : slugify(partitura.tema);
    const fileName = `${temaSlug}-${instrumento}.pdf`;

    const expiresAt = Date.now() + PARTITURA_READ_URL_TTL_MS;

    const [url] = await auth.admin
      .storage()
      .bucket(STORAGE_BUCKET)
      .file(partitura.storagePath)
      .getSignedUrl({
        version: "v4",
        action: "read",
        expires: expiresAt,
        ...(download
          ? { responseDisposition: `attachment; filename="${fileName}"` }
          : {}),
      });

    return NextResponse.json({
      url,
      expiresAt: new Date(expiresAt).toISOString(),
    });
  } catch (err) {
    console.error("Error firmando partitura:", err?.message);
    return NextResponse.json(
      { error: "No se pudo abrir la partitura" },
      { status: 500 }
    );
  }
}
