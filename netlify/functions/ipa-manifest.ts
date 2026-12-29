// Serves the itms-services manifest.plist iOS needs for an over-the-air .ipa install.
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2GetFileInfo,
  getBuildFolderPrefix,
  readSidecarMetadata,
  writeSidecarMetadata,
  decodeFileInfo,
  getSignedB2DownloadUrl,
} from '../lib/b2Auth';

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export default async (req: Request) => {
  const url = new URL(req.url);
  const fileId = url.searchParams.get('id');
  if (!fileId) {
    return new Response('Missing id', { status: 400 });
  }

  let auth;
  let bucket;
  let file;
  try {
    auth = await getB2Auth();
    [bucket, file] = await Promise.all([
      resolveB2Bucket(auth),
      b2GetFileInfo(auth, fileId),
    ]);
  } catch (err) {
    console.error('[IpaManifest] B2 auth/lookup error:', err);
    return new Response('Server not configured', { status: 500 });
  }

  if (!file || file.action === 'hide') {
    return new Response('File not found', { status: 404 });
  }

  const buildPrefix = getBuildFolderPrefix(file.fileName);
  const sidecar = await readSidecarMetadata(auth, bucket.bucketId, buildPrefix);
  const props = { ...decodeFileInfo(file.fileInfo), ...(sidecar || {}) };
  const originalName: string = props.original_name || file.fileName.split('/').pop() || 'app.ipa';

  let bundleId = props.builddrop_bundle_id;
  let bundleVersion = props.builddrop_bundle_version;
  let title = props.builddrop_app_name || originalName.replace(/\.ipa$/i, '');

  if (!bundleId || bundleId.startsWith('com.builddrop.')) {
    try {
      const AppInfoParser: any = (await import('app-info-parser')).default || (await import('app-info-parser'));
      const { createWriteStream } = await import('fs');
      const { unlink } = await import('fs/promises');
      const { pipeline } = await import('stream/promises');
      const { Readable } = await import('stream');
      const { tmpdir } = await import('os');
      const { join } = await import('path');

      const tmpPath = join(tmpdir(), `ipa-manifest-${fileId.slice(-12)}-${Date.now()}.ipa`);
      const fileRes = await fetch(
        `${auth.downloadUrl}/b2api/v2/b2_download_file_by_id?fileId=${encodeURIComponent(fileId)}`,
        { headers: { Authorization: auth.authorizationToken } }
      );

      if (fileRes.ok && fileRes.body) {
        await pipeline(Readable.fromWeb(fileRes.body as any), createWriteStream(tmpPath));
        const parser = new AppInfoParser(tmpPath);
        const result: any = await parser.parse();

        if (result?.CFBundleIdentifier) {
          bundleId = result.CFBundleIdentifier;
          if (result.CFBundleShortVersionString || result.CFBundleVersion) {
            bundleVersion = result.CFBundleShortVersionString || result.CFBundleVersion;
          }
          if (result.CFBundleDisplayName || result.CFBundleName) {
            title = result.CFBundleDisplayName || result.CFBundleName;
          }

          const updates: Record<string, string> = { builddrop_bundle_id: bundleId.slice(0, 100) };
          if (bundleVersion) updates.builddrop_bundle_version = bundleVersion.slice(0, 50);
          if (title) updates.builddrop_app_name = title.slice(0, 100);

          writeSidecarMetadata(auth, bucket.bucketId, buildPrefix, updates).catch(() => {});
        }
        await unlink(tmpPath).catch(() => {});
      }
    } catch (err) {
      console.warn('[IpaManifest] Dynamic bundleId extraction warning:', err);
    }
  }

  bundleId = bundleId || `com.builddrop.${fileId.slice(0, 12).toLowerCase()}`;
  bundleVersion = bundleVersion || '1.0.0';

  const downloadParams = new URLSearchParams({ id: fileId, name: originalName });
  const fallbackUrl = `${url.origin}/api/download-file?${downloadParams.toString()}`;
  const asciiName = originalName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, "'");
  const contentDisposition = `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(originalName)}`;
  const directB2Url = await getSignedB2DownloadUrl(auth, bucket, file.fileName, contentDisposition, 3600).catch(
    () => null
  );
  const ipaDownloadUrl = directB2Url || fallbackUrl;

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>items</key>
  <array>
    <dict>
      <key>assets</key>
      <array>
        <dict>
          <key>kind</key>
          <string>software-package</string>
          <key>url</key>
          <string>${escapeXml(ipaDownloadUrl)}</string>
        </dict>
      </array>
      <key>metadata</key>
      <dict>
        <key>bundle-identifier</key>
        <string>${escapeXml(bundleId)}</string>
        <key>bundle-version</key>
        <string>${escapeXml(bundleVersion)}</string>
        <key>kind</key>
        <string>software</string>
        <key>title</key>
        <string>${escapeXml(title)}</string>
      </dict>
    </dict>
  </array>
</dict>
</plist>`;

  return new Response(plist, {
    status: 200,
    headers: {
      'Content-Type': 'text/xml; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
};

export const config: Config = {
  path: '/api/ipa-manifest',
};
