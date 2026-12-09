# Ventolera — Sitio y panel de gestión

Sitio web de la banda **La Ventolera** y panel privado para administrar temas, partituras, audios y recibos.

> Proyecto de portfolio. No incluye datos reales ni credenciales.

## Funcionalidades

- Landing pública: portada, historia, álbumes, galería, plataformas y lanzamientos.
- Panel privado: temas, partituras en PDF, audios, recibos y administración.
- Partituras y audio en Firebase Storage con URLs firmadas; recibos en Google Drive.
- Autenticación y permisos por rol.
- Reproductor de audio y navegación por tema.

## Stack

- Next.js 16 (App Router) + React 19
- Firebase (Auth, Firestore, Storage) + Firebase Admin
- Google Drive API (OAuth) para recibos y scripts legado
- Tailwind CSS 4, Framer Motion, Swiper
- pdf-parse / pdfjs-dist para procesar partituras
- API Routes para audio, partituras, recibos y usuarios

## Estructura

```
app/
├── page.jsx        landing pública
├── dashboard/      panel de gestión
├── escuela/        sección de escuela
├── ventoapp/       acceso a la app
└── api/            audio, partituras, PDFs de recibos, usuarios
lib/                auth, permisos, storage, slugs
pdfs/               PDF suelto legado
scripts/            audio, recibos/permisos, migración e inventario de partituras (y scripts Drive legado)
```

## Puesta en marcha

Requisitos: Node.js 20 o superior (requisito de Next.js 16) y npm.

```bash
npm install
cp .env.example .env.local     # Windows PowerShell: Copy-Item .env.example .env.local
npm run dev
```

Abrir `http://localhost:3000`.

### Variables de entorno

`.env.local` no se versiona; [`.env.example`](.env.example) lista solo los nombres. Se necesitan dos grupos:

- **Google Drive / OAuth:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` y `GOOGLE_REFRESH_TOKEN`. El refresh token se obtiene con `node scripts/generateAuthUrl.js` y el canje local con `scripts/exchangeOAuthToken.js`; **`/api/oauth2callback` fue retirado en la Etapa 2**. Drive se usa solo para recibos y scripts legado.
- **Firebase Admin SDK:** `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL` y `FIREBASE_PRIVATE_KEY` (con los saltos de línea escapados como `\n`).

### Credenciales de los scripts

`serviceAccountKey.json`, en la raíz de la app, no se versiona. Lo usan los scripts de Firestore/Storage (`seedTemas`, `audioStatus`, `uploadAudio`, `migratePartiturasToStorage`, `partiturasStatus`, etc.). `migratePartiturasToStorage` y `partiturasStatus` aceptan `--drive-oauth` para leer Drive con el `refresh_token` de `.env.local`.

### Migración e inventario de partituras

```bash
npm run partituras:migrate -- --drive-oauth              # dry-run completo
npm run partituras:migrate -- --drive-oauth --verify-only
npm run partituras:migrate -- --drive-oauth --apply      # requiere backup
node scripts/partiturasStatus.js --drive-oauth           # inventario read-only
```

Guía completa: [`docs/operacion/migracion-partituras.md`](../docs/operacion/migracion-partituras.md).

**Legado:** `scripts/uploadPartituras.js`, `mergeDriveIds.js`, `uploadToStorage.js` y los JSON `partituras*.json`/`driveFiles.json` **no se usan**. `uploadPartituras.js` reinyecta documentos viejos desde el merged y pisa `updatedAt`; su entrada `upload:partituras` fue retirada del `package.json` en 3.6. No ejecutarlo.

## Seguridad

- `.env.local` y `serviceAccountKey.json` no se versionan.
- La API key web de Firebase es pública por diseño; se restringe por dominio.
- El panel requiere autenticación y permisos.

## Capturas

_(pendiente: agregar en `docs/screenshots/`)_
