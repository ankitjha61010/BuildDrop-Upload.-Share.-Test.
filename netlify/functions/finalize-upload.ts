// Post-upload finalization hook. Backblaze B2 files are served through our authenticated
// /api/download-file proxy, so no per-file public ACL change is needed.
import type { Config } from '@netlify/functions';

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

  return Response.json({ success: true });
};

export const config: Config = {
  path: '/api/finalize-upload',
};
