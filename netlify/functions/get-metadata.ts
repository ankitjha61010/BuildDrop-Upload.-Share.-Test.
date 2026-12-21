// Netlify Function: retrieves metadata for a Backblaze B2 file using the site owner's B2 credentials.
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2GetFileInfo,
  getBuildFolderPrefix,
  readSidecarMetadata,
  decodeFileInfo,
} from '../lib/b2Auth';

export default async (req: Request) => {
  const url = new URL(req.url);
  const fileId = url.searchParams.get('id');

  if (!fileId) {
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
    const file = await b2GetFileInfo(auth, fileId);
    if (!file || file.action === 'hide') {
      return Response.json({ error: 'File not found or deleted from storage', trashed: true }, { status: 404 });
    }

    const baseProps = decodeFileInfo(file.fileInfo);
    const buildPrefix = getBuildFolderPrefix(file.fileName);
    const sidecar = await readSidecarMetadata(auth, bucket.bucketId, buildPrefix);
    const props = { ...baseProps, ...(sidecar || {}) };
    const baseName = file.fileName.split('/').pop() || 'Shared File';

    return Response.json({
      id: file.fileId,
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
