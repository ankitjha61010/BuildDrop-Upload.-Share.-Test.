// Post-upload finalization hook. Backblaze B2 files are served through our authenticated
// /api/download-file proxy, and this hook generates a 6-character short link for sharing.
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2GetFileInfo,
  getBuildFolderPrefix,
  createShortLink,
} from '../lib/b2Auth';

export default async (req: Request) => {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let fileId: unknown;
  try {
    const body = await req.json();
    fileId = body?.fileId;
  } catch {
    return new Response('Invalid JSON body', { status: 400 });
  }

  if (!fileId || typeof fileId !== 'string') {
    return new Response('Missing fileId', { status: 400 });
  }

  try {
    const auth = await getB2Auth();
    const bucket = await resolveB2Bucket(auth);
    const file = await b2GetFileInfo(auth, fileId).catch(() => null);
    const buildPrefix = file ? getBuildFolderPrefix(file.fileName) : undefined;
    const shortCode = await createShortLink(auth, bucket, fileId, buildPrefix);

    return Response.json({ success: true, shortCode });
  } catch (err: any) {
    console.error('[FinalizeUpload] Failed to generate short link:', err);
    return Response.json({ success: true, shortLinkError: err?.message || 'Unknown error' });
  }
};

export const config: Config = {
  path: '/api/finalize-upload',
};
