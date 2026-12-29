// Redirects downloads directly to a short-lived signed Backblaze B2 URL (bypassing the edge
// proxy bottleneck for full native download speed + Range support), with streaming fallback.
import type { Config } from '@netlify/edge-functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2GetFileInfo,
  encodeB2FileNameHeader,
} from '../lib/b2Auth.ts';

export default async (request: Request) => {
  try {
    const url = new URL(request.url);
    const fileId = url.searchParams.get('id');
    const requestedName = url.searchParams.get('name') || 'download';
    const isInline = url.searchParams.get('inline') === '1';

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

    const asciiName = requestedName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
    const contentDisposition = isInline
      ? 'inline'
      : `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(requestedName)}`;

    // Try direct signed Backblaze B2 download redirect so bytes don't double-hop through Netlify Edge
    try {
      const [file, bucket] = await Promise.all([
        b2GetFileInfo(auth, fileId),
        resolveB2Bucket(auth),
      ]);

      if (!file || file.action === 'hide') {
        return new Response('File not found', { status: 404 });
      }

      if (bucket.bucketName) {
        const authRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_download_authorization`, {
          method: 'POST',
          headers: {
            Authorization: auth.authorizationToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            bucketId: bucket.bucketId,
            fileNamePrefix: file.fileName,
            validDurationInSeconds: 3600,
            b2ContentDisposition: contentDisposition,
          }),
        });

        if (authRes.ok) {
          const authData = await authRes.json();
          if (authData?.authorizationToken) {
            const directUrl =
              `${auth.downloadUrl}/file/${encodeURIComponent(bucket.bucketName)}/${encodeB2FileNameHeader(file.fileName)}` +
              `?Authorization=${encodeURIComponent(authData.authorizationToken)}` +
              `&b2ContentDisposition=${encodeURIComponent(contentDisposition)}`;

            return new Response(null, {
              status: 302,
              headers: {
                Location: directUrl,
                'Cache-Control': 'private, max-age=300',
              },
            });
          }
        }
      }
    } catch (redirectErr) {
      console.warn('[DownloadFile] Direct B2 redirect failed, falling back to proxy:', redirectErr);
    }

    // Fallback: stream through Edge Function if direct signed URL generation fails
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

    headers.set('Content-Disposition', contentDisposition);
    headers.set('Cache-Control', 'public, max-age=86400');

    return new Response(b2Res.body, { status: b2Res.status, headers });
  } catch (err: any) {
    console.error('[DownloadFile] Edge function exception:', err);
    return new Response(err?.message || 'Internal Edge Function Error', { status: 500 });
  }
};

export const config: Config = {
  path: '/api/download-file',
};
