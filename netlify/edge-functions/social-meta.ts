// Rewrites the static index.html's Open Graph / Twitter meta tags with the specific build's own
// name and description before handing the page to a link-preview crawler (Slack, WhatsApp, etc).
import type { Config, Context } from '@netlify/edge-functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2GetFileInfo,
  getBuildFolderPrefix,
  readSidecarMetadata,
  decodeFileInfo,
  isShortCode,
  resolveShortCode,
} from '../lib/b2Auth.ts';

const SECRET_KEY = 'BuildDropShareKey2026';

const CRAWLER_UA_REGEX =
  /bot|facebookexternalhit|slackbot|twitterbot|discordbot|telegrambot|whatsapp|linkedinbot|pinterest|redditbot|skypeuripreview|iframely|embedly|outbrain|flipboard|w3c_validator|nuzzel|vkshare|quora link preview/i;

function decodeFileId(token: string): string {
  if (!token) return '';
  if (!token.startsWith('bd_')) return token;

  try {
    const rawToken = token.slice(3);
    let base64 = rawToken.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4 !== 0) {
      base64 += '=';
    }
    const xorStr = atob(base64);
    let fileId = '';
    for (let i = 0; i < xorStr.length; i++) {
      const charCode = xorStr.charCodeAt(i) ^ SECRET_KEY.charCodeAt(i % SECRET_KEY.length);
      fileId += String.fromCharCode(charCode);
    }
    return fileId;
  } catch {
    return token;
  }
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function replaceMetaContent(html: string, selector: RegExp, content: string): string {
  return html.replace(selector, (_match, prefix) => `${prefix}${content}"`);
}

function extractShareToken(pathname: string): string {
  if (pathname.startsWith('/file/')) {
    return pathname.slice('/file/'.length).replace(/\/+$/, '');
  }
  if (pathname.startsWith('/watch/')) {
    return pathname.slice('/watch/'.length).replace(/\/+$/, '');
  }
  const trimmed = pathname.replace(/^\/+|\/+$/g, '');
  if (isShortCode(trimmed)) {
    return trimmed;
  }
  return '';
}

export default async (request: Request, context: Context) => {
  const url = new URL(request.url);
  const rawToken = extractShareToken(url.pathname);
  if (!rawToken) {
    return context.next();
  }

  const response = await context.next();

  const userAgent = request.headers.get('User-Agent') || '';
  if (!CRAWLER_UA_REGEX.test(userAgent)) {
    return response;
  }

  const contentType = response.headers.get('Content-Type') || '';
  if (!contentType.includes('text/html')) {
    return response;
  }

  try {
    const decodedToken = decodeURIComponent(rawToken);
    let fileId = decodeFileId(decodedToken);
    if (!fileId) return response;

    let title = 'Build Drop Air — Upload. Share. Test.';
    let description =
      'High-speed file uploading and sharing platform backed by Backblaze B2 and Netlify.';
    const image = `${url.origin}/og-image.png?v=3`;

    const auth = await getB2Auth();
    const bucket = await resolveB2Bucket(auth);

    if (isShortCode(fileId)) {
      const mapping = await resolveShortCode(auth, bucket, fileId);
      if (!mapping) return response;
      fileId = mapping.fileId;
    }

    const file = await b2GetFileInfo(auth, fileId);

    if (file && file.action !== 'hide') {
      const sidecar = await readSidecarMetadata(auth, bucket.bucketId, getBuildFolderPrefix(file.fileName));
      const props = { ...decodeFileInfo(file.fileInfo), ...(sidecar || {}) };
      const baseName = file.fileName.split('/').pop() || 'Shared Build';
      const appName = props.builddrop_app_name || props.original_name || baseName;
      title = `${appName} — Build Drop Air`;
      const rawDesc = props.builddrop_description || `Download "${appName}" - shared via Build Drop Air.`;
      description = rawDesc.length > 200 ? `${rawDesc.slice(0, 197)}...` : rawDesc;
    }

    let html = await response.text();

    html = html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(title)}</title>`);
    html = replaceMetaContent(html, /(<meta name="description" content=")[^"]*"/, escapeHtml(description));
    html = replaceMetaContent(html, /(<meta property="og:title" content=")[^"]*"/, escapeHtml(title));
    html = replaceMetaContent(html, /(<meta property="og:description" content=")[^"]*"/, escapeHtml(description));
    html = replaceMetaContent(html, /(<meta property="og:image" content=")[^"]*"/, escapeHtml(image));
    html = replaceMetaContent(html, /(<meta name="twitter:title" content=")[^"]*"/, escapeHtml(title));
    html = replaceMetaContent(html, /(<meta name="twitter:description" content=")[^"]*"/, escapeHtml(description));
    html = replaceMetaContent(html, /(<meta name="twitter:image" content=")[^"]*"/, escapeHtml(image));
    html = html.replace(
      /(<meta property="og:site_name" content="[^"]*"\s*\/>)/,
      `$1\n    <meta property="og:url" content="${escapeHtml(request.url)}" />`
    );

    const headers = new Headers(response.headers);
    headers.set('Content-Type', 'text/html; charset=UTF-8');
    headers.delete('Content-Length');

    return new Response(html, { status: response.status, headers });
  } catch (err) {
    console.error('[SocialMeta] Failed to rewrite share preview meta tags:', err);
    return response;
  }
};

export const config: Config = {
  path: '/*',
};
