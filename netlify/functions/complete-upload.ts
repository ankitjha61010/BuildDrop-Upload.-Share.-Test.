// Completes a Backblaze B2 Large File multi-part upload by calling b2_finish_large_file
// with the SHA-1 hashes of all uploaded parts.
import type { Config } from '@netlify/functions';
import { getB2Auth, decodeFileInfo } from '../lib/b2Auth';

export default async (req: Request) => {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let fileId: unknown, partSha1Array: unknown;
  try {
    const body = await req.json();
    fileId = body?.fileId;
    partSha1Array = body?.partSha1Array;
  } catch {
    return new Response('Invalid JSON body', { status: 400 });
  }

  if (!fileId || typeof fileId !== 'string') {
    return new Response('Missing fileId', { status: 400 });
  }
  if (!Array.isArray(partSha1Array) || partSha1Array.length === 0) {
    return new Response('Missing or invalid partSha1Array', { status: 400 });
  }

  try {
    const auth = await getB2Auth();
    const finishRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_finish_large_file`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fileId, partSha1Array }),
    });

    if (!finishRes.ok) {
      const detail = await finishRes.text().catch(() => '');
      console.error('[CompleteUpload] B2 finish_large_file failed:', finishRes.status, detail);
      return new Response(`Failed to finish B2 upload: ${detail}`, { status: 502 });
    }

    const finished = await finishRes.json();
    const props = decodeFileInfo(finished.fileInfo);
    const baseName = finished.fileName?.split('/').pop() || 'file';

    return Response.json({
      id: finished.fileId,
      name: props.original_name || baseName,
      size: String(finished.contentLength || 0),
      mimeType: finished.contentType || 'application/octet-stream',
      createdTime: new Date(finished.uploadTimestamp || Date.now()).toISOString(),
      properties: props,
    });
  } catch (err: any) {
    console.error('[CompleteUpload] Unexpected error:', err);
    return new Response(err?.message || 'Server error', { status: 500 });
  }
};

export const config: Config = {
  path: '/api/complete-upload',
};
