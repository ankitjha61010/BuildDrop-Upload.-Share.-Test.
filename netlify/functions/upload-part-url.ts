// Issues a fresh Backblaze B2 upload part URL for an in-progress large file upload
// (used when a part upload fails or its uploadAuthToken needs refreshing).
import type { Config } from '@netlify/functions';
import { getB2Auth } from '../lib/b2Auth';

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
    const res = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_part_url`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fileId }),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return new Response(`Failed to get B2 upload part URL: ${detail}`, { status: 502 });
    }

    const data = await res.json();
    return Response.json({
      uploadUrl: data.uploadUrl,
      uploadAuthToken: data.authorizationToken,
    });
  } catch (err: any) {
    console.error('[UploadPartUrl] Error:', err);
    return new Response(err?.message || 'Server error', { status: 500 });
  }
};

export const config: Config = {
  path: '/api/upload-part-url',
};
