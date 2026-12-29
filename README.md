# Build Drop Air — Upload. Share. Test.

> **Frontend-first file drop & sharing app, backed by Backblaze B2**
> Upload any file (IPA, APK, ZIP, video, docs, anything) up to 12 GB, get a short shareable link (`/<shortCode>`) and QR code, and let it auto-delete after a 1-month window. Deployed as a static site + Netlify Functions.

---

## 🌟 Key Features

1. **12 GB Resumable Chunked Uploads**
   - 8 MB chunked uploads straight from the browser to Backblaze B2's resumable upload API.
   - Pause/resume, live speed + ETA, automatic retry with exponential backoff.
   - Accepts any file type (IPA, APK, ZIP, video, docs, images, anything).

2. **No Sign-In Required, for Anyone**
   - Uploads and downloads are proxied through server-side Netlify Functions that hold the site owner's Backblaze B2 credentials.
   - Neither the uploader nor the recipient ever needs an account or sees any credentials.

3. **1-Month Ephemeral Links**
   - Every public upload gets a 1-month expiration window, and is automatically cleaned up from Backblaze B2 after expiration.
   - Live countdown timer on the share page.

4. **Instant Short Links & QR Code Sharing**
   - Generates a short 6-character share link (`/<shortCode>`) and matching QR code for every upload.
   - No tokens or credentials embedded in the generated URL.

---

## 🏗️ Architecture

- **Frontend**: React 18 + TypeScript + Tailwind, built with Vite.
- **Backend**: Netlify Functions (`netlify/functions/`) + Edge Functions (`netlify/edge-functions/`), backed by Backblaze B2 (`netlify/lib/b2Auth.ts`).
- Files live in a private Backblaze B2 bucket managed by the site owner.

## 🚀 Local Development

```bash
npm install
npm run dev:netlify   # runs `netlify dev`, so /api/* Functions actually work locally
```

Plain `npm run dev` (bare Vite) will NOT work for uploads/downloads — those endpoints are Netlify Functions and don't exist under plain Vite dev.

### Environment variables (`.env`)
```env
B2_KEY_ID=...
B2_APPLICATION_KEY=...
B2_BUCKET_NAME=...
```

## 🌐 Deploy to Netlify

1. Push this repo, then **Add new site > Import an existing project** in Netlify.
2. Build command: `npm run build`, publish directory: `dist` (already set in `netlify.toml`).
3. Set the environment variables above under **Site configuration > Environment variables**.

## 🔒 Security Architecture

- **No client credentials**: Backblaze B2 credentials stay on the server and are never exposed to the browser.
- **Clean short URLs**: `/<shortCode>` carries only a random 6-character code.
- **Strict security headers**: configured in `netlify.toml`.
