// Netlify Function: retrieves metadata for a Backblaze B2 file using the site owner's B2 credentials.
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2GetFileInfo,
  getBuildFolderPrefix,
  readSidecarMetadata,
  decodeFileInfo,
  isShortCode,
  resolveShortCode,
} from '../lib/b2Auth';

export default async (req: Request) => {
  const url = new URL(req.url);
  const rawId = url.searchParams.get('id');

  if (!rawId) {
    return new Response('Missing file ID', { status: 400 });
  }

  let auth;
  let bucket;
  try {
    auth = await getB2Auth();
    bucket = await resolveB2Bucket(auth);
  } catch (err) {
    console.error('[GetMetadata] B2 auth error:', err);
    return new Response('Server auth configuration error', { status: 500 });
  }

  try {
    let resolvedFileId = rawId;
    let resolvedShortCode: string | undefined;

    if (isShortCode(rawId)) {
      const mapping = await resolveShortCode(auth, bucket, rawId);
      if (!mapping) {
        return Response.json({ error: 'File not found or deleted from storage', trashed: true }, { status: 404 });
      }
      resolvedFileId = mapping.fileId;
      resolvedShortCode = rawId.toLowerCase();
    }

    const file = await b2GetFileInfo(auth, resolvedFileId);
    if (!file || file.action === 'hide') {
      return Response.json({ error: 'File not found or deleted from storage', trashed: true }, { status: 404 });
    }

    const baseProps = decodeFileInfo(file.fileInfo);
    const buildPrefix = getBuildFolderPrefix(file.fileName);
    const sidecar = await readSidecarMetadata(auth, bucket.bucketId, buildPrefix).catch(() => null);
    const props = { ...baseProps, ...(sidecar || {}) };
    const baseName = file.fileName.split('/').pop() || 'Shared File';

    return Response.json({
      id: file.fileId,
      shortCode: props.builddrop_short_code || resolvedShortCode,
      name: props.original_name || baseName,
      size: String(file.contentLength || 0),
      mimeType: file.contentType || 'application/octet-stream',
      createdTime: new Date(file.uploadTimestamp || Date.now()).toISOString(),
      properties: props,
      trashed: false,
    });
  } catch (err: any) {
    console.error('[GetMetadata] Unexpected error:', err);
    return new Response(err?.message || 'Server error', { status: 500 });
  }
};

export const config: Config = {
  path: '/api/get-metadata',
};
