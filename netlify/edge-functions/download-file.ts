// Streams a Backblaze B2 file's bytes through our own domain with full Range support
// for iOS OTA installs (.ipa), video streaming, and mobile downloads.
import type { Config, Context } from '@netlify/edge-functions';
import { getB2Auth } from '../lib/b2Auth.ts';

export default async (request: Request, context: Context) => {
  try {
    const url = new URL(request.url);
    const fileId = url.searchParams.get('id');
    const requestedName = url.searchParams.get('name') || 'download';

    if (!fileId) {
      return new Response('Missing id', { status: 400 });
    }

    let auth;
    try {
      auth = await getB2Auth();
    } catch (err) {
      console.error('[DownloadFile] B2 auth error:', err);
      return new Response('Server not configured', { status: 500 });
    }

    const b2Headers: Record<string, string> = {
      Authorization: auth.authorizationToken,
    };

    const clientRange = request.headers.get('Range');
    if (clientRange) {
      b2Headers['Range'] = clientRange;
    }

    const b2Res = await fetch(
      `${auth.downloadUrl}/b2api/v2/b2_download_file_by_id?fileId=${encodeURIComponent(fileId)}`,
      { headers: b2Headers }
    );

    if (!b2Res.ok || !b2Res.body) {
      const detail = await b2Res.text().catch(() => '');
      console.error('[DownloadFile] B2 fetch failed:', b2Res.status, detail);
      return new Response(`Failed to fetch file from Backblaze B2 (HTTP ${b2Res.status}): ${detail}`, {
        status: b2Res.status === 404 ? 404 : 502,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    const length = b2Res.headers.get('Content-Length');
    const shouldConsumeOnComplete = url.searchParams.get('consume') === '1';
    let responseBody: ReadableStream = b2Res.body;

    if (shouldConsumeOnComplete) {
      let transferredBytes = 0;
      const expectedLength = parseInt(length || '0', 10);
      const transformStream = new TransformStream({
        transform(chunk, controller) {
          transferredBytes += chunk.byteLength || chunk.length || 0;
          controller.enqueue(chunk);
        },
        flush() {
          if (!expectedLength || transferredBytes >= expectedLength) {
            context.waitUntil(
              fetch(new URL('/api/consume-download', request.url), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ fileId }),
              }).catch(() => {})
            );
          }
        },
      });
      responseBody = b2Res.body.pipeThrough(transformStream);
    }

    const isInline = url.searchParams.get('inline') === '1';
    const asciiName = requestedName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
    const headers = new Headers();

    let contentType = b2Res.headers.get('Content-Type') || 'application/octet-stream';
    if (isInline && (contentType.includes('octet-stream') || contentType === 'application/octet-stream')) {
      contentType = 'image/png';
    }
    headers.set('Content-Type', contentType);

    if (length) headers.set('Content-Length', length);

    const contentRange = b2Res.headers.get('Content-Range');
    if (contentRange) headers.set('Content-Range', contentRange);

    const acceptRanges = b2Res.headers.get('Accept-Ranges');
    if (acceptRanges) headers.set('Accept-Ranges', acceptRanges);

    if (isInline) {
      headers.set('Content-Disposition', 'inline');
    } else {
      headers.set(
        'Content-Disposition',
        `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(requestedName)}`
      );
    }
    headers.set('Cache-Control', 'public, max-age=86400');

    return new Response(responseBody, { status: b2Res.status, headers });
  } catch (err: any) {
    console.error('[DownloadFile] Edge function exception:', err);
    return new Response(err?.message || 'Internal Edge Function Error', { status: 500 });
  }
};

export const config: Config = {
  path: '/api/download-file',
};
