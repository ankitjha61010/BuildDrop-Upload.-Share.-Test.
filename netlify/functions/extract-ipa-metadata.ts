// Runs (fire-and-forget from the client) right after a .ipa/.apk finishes uploading:
// downloads the file to temp disk from Backblaze B2, parses embedded Info.plist / AndroidManifest.xml,
// uploads the extracted icon PNG to B2, and saves metadata into the build folder's metadata.json sidecar.
import type { Config } from '@netlify/functions';
import { createWriteStream } from 'fs';
import { unlink } from 'fs/promises';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import { tmpdir } from 'os';
import { join } from 'path';
import AppInfoParser from 'app-info-parser';
import {
  getB2Auth,
  resolveB2Bucket,
  b2GetFileInfo,
  b2UploadSmallFile,
  getBuildFolderPrefix,
  readSidecarMetadata,
  writeSidecarMetadata,
  decodeFileInfo,
} from '../lib/b2Auth';

const MAX_EXTRACT_BYTES = 150 * 1024 * 1024;

async function uploadIconImageToB2(
  auth: Awaited<ReturnType<typeof getB2Auth>>,
  bucketId: string,
  buildPrefix: string,
  fileId: string,
  base64Data: string
): Promise<string | undefined> {
  try {
    const match = base64Data.match(/^data:(image\/\w+);base64,(.+)$/);
    if (!match) return undefined;

    const bytes = new Uint8Array(Buffer.from(match[2], 'base64'));
    const iconFileName = `${buildPrefix}icon_${fileId.slice(-10)}.png`;
    const iconFile = await b2UploadSmallFile(auth, bucketId, iconFileName, match[1], bytes);
    return `/api/download-file?id=${iconFile.fileId}&inline=1`;
  } catch (err) {
    console.error('[ExtractIpa] Error uploading icon to B2:', err);
    return undefined;
  }
}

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

  let auth;
  let bucket;
  try {
    auth = await getB2Auth();
    bucket = await resolveB2Bucket(auth);
  } catch (err) {
    console.error('[ExtractIpa] B2 auth error:', err);
    return new Response('Server not configured', { status: 500 });
  }

  const fileMeta = await b2GetFileInfo(auth, fileId);
  if (!fileMeta || fileMeta.action === 'hide') {
    return Response.json({ success: false, reason: 'not_found' });
  }

  const buildPrefix = getBuildFolderPrefix(fileMeta.fileName);
  const sidecar = await readSidecarMetadata(auth, bucket.bucketId, buildPrefix);
  const props = { ...decodeFileInfo(fileMeta.fileInfo), ...(sidecar || {}) };

  if (Number(fileMeta.contentLength) > MAX_EXTRACT_BYTES) {
    return Response.json({ success: false, reason: 'file_too_large' });
  }

  const originalName = props.original_name || fileMeta.fileName.split('/').pop() || '';
  const isApk = /\.apk$/i.test(originalName);
  const ext = isApk ? 'apk' : 'ipa';

  const tmpPath = join(tmpdir(), `builddrop-${fileId.slice(-12)}-${Date.now()}.${ext}`);
  try {
    const fileRes = await fetch(
      `${auth.downloadUrl}/b2api/v2/b2_download_file_by_id?fileId=${encodeURIComponent(fileId)}`,
      { headers: { Authorization: auth.authorizationToken } }
    );
    if (!fileRes.ok || !fileRes.body) {
      console.error('[ExtractIpa] Failed to fetch file bytes from B2:', fileRes.status);
      return Response.json({ success: false, reason: 'download_failed' });
    }
    await pipeline(Readable.fromWeb(fileRes.body as any), createWriteStream(tmpPath));

    const parser = new AppInfoParser(tmpPath);
    const result: any = await parser.parse();

    let rawAppName = result?.CFBundleDisplayName || result?.CFBundleName || result?.application?.label;
    if (Array.isArray(rawAppName)) rawAppName = rawAppName[0];
    if (typeof rawAppName === 'object' && rawAppName) rawAppName = rawAppName.value || rawAppName[0];

    const bundleId: string | undefined = result?.CFBundleIdentifier || result?.package;
    const bundleVersion: string | undefined =
      result?.CFBundleShortVersionString || result?.versionName || result?.CFBundleVersion;
    const buildNumber: string | undefined =
      result?.CFBundleVersion || (result?.versionCode ? result.versionCode.toString() : undefined);

    let appIconData: string | undefined = undefined;

    const densityRegexes = [
      /mipmap-xxxhdpi.*ic_launcher.*\.(png|webp)$/i,
      /mipmap-xxhdpi.*ic_launcher.*\.(png|webp)$/i,
      /drawable-xxxhdpi.*ic_launcher.*\.(png|webp)$/i,
      /drawable-xxhdpi.*ic_launcher.*\.(png|webp)$/i,
      /mipmap-xxxhdpi.*\.(png|webp)$/i,
      /mipmap-xxhdpi.*\.(png|webp)$/i,
      /drawable-xxxhdpi.*\.(png|webp)$/i,
      /drawable-xxhdpi.*\.(png|webp)$/i,
      /mipmap-xhdpi.*ic_launcher.*\.(png|webp)$/i,
      /mipmap-hdpi.*ic_launcher.*\.(png|webp)$/i,
      /AppIcon.*60x60@3x\.png$/i,
      /AppIcon.*60x60@2x\.png$/i,
    ];

    if (typeof (parser as any).getEntry === 'function') {
      for (const regex of densityRegexes) {
        try {
          const iconBuffer = await (parser as any).getEntry(regex);
          if (iconBuffer && iconBuffer.length > 0) {
            const isWebp = iconBuffer.length > 12 && iconBuffer.toString('utf8', 8, 12) === 'WEBP';
            const mime = isWebp ? 'image/webp' : 'image/png';
            const base64 = Buffer.from(iconBuffer).toString('base64');
            appIconData = `data:${mime};base64,${base64}`;
            break;
          }
        } catch {}
      }
    }

    if (!appIconData) {
      let rawIconPaths: any = result?.application?.icon || result?.icon;
      if (rawIconPaths && !Array.isArray(rawIconPaths) && typeof rawIconPaths === 'object') {
        rawIconPaths = Object.values(rawIconPaths);
      }

      if (Array.isArray(rawIconPaths)) {
        const pngPaths: string[] = rawIconPaths
          .map((p: any) => (typeof p === 'string' ? p : p?.path || ''))
          .filter((p: string) => typeof p === 'string' && /\.(png|webp)$/i.test(p));

        const scorePath = (p: string) => {
          let score = 0;
          const lower = p.toLowerCase();
          if (lower.includes('xxxhdpi') || lower.includes('512') || lower.includes('192')) score += 50;
          else if (lower.includes('xxhdpi') || lower.includes('144')) score += 40;
          else if (lower.includes('xhdpi') || lower.includes('96')) score += 30;
          else if (lower.includes('hdpi') || lower.includes('72')) score += 20;

          if (lower.includes('ic_launcher') || lower.includes('app_icon')) score += 15;
          if (lower.includes('foreground') || lower.includes('background')) score -= 5;
          return score;
        };

        pngPaths.sort((a, b) => scorePath(b) - scorePath(a));

        for (const candidatePath of pngPaths) {
          if (typeof (parser as any).getEntry === 'function') {
            try {
              const iconBuffer = await (parser as any).getEntry(candidatePath);
              if (iconBuffer && iconBuffer.length > 0) {
                const isWebp = iconBuffer.length > 12 && iconBuffer.toString('utf8', 8, 12) === 'WEBP';
                const mime = isWebp ? 'image/webp' : 'image/png';
                const base64 = Buffer.from(iconBuffer).toString('base64');
                appIconData = `data:${mime};base64,${base64}`;
                break;
              }
            } catch {}
          }
        }
      }
    }

    if (!appIconData) {
      let rawIconData = result?.icon;
      if (rawIconData && typeof rawIconData.then === 'function') {
        rawIconData = await rawIconData;
      }
      if (typeof rawIconData === 'string' && rawIconData.startsWith('data:image/')) {
        appIconData = rawIconData;
      }
    }

    let iconUrl: string | undefined = undefined;
    if (appIconData && appIconData.startsWith('data:image/') && !props.builddrop_app_icon) {
      iconUrl = await uploadIconImageToB2(auth, bucket.bucketId, buildPrefix, fileId, appIconData);
    }

    const updates: Record<string, string> = {};
    if (bundleId) updates.builddrop_bundle_id = bundleId.slice(0, 100);
    if (bundleVersion) updates.builddrop_bundle_version = bundleVersion.slice(0, 50);
    if (buildNumber) updates.builddrop_build_number = buildNumber.slice(0, 50);
    if (typeof rawAppName === 'string' && rawAppName) updates.builddrop_app_name = rawAppName.slice(0, 100);
    if (iconUrl) updates.builddrop_app_icon = iconUrl.slice(0, 200);

    if (Object.keys(updates).length > 0) {
      await writeSidecarMetadata(auth, bucket.bucketId, buildPrefix, updates);
    }

    return Response.json({
      success: true,
      bundleId,
      bundleVersion,
      appName: rawAppName,
      appIconUrl: iconUrl || props.builddrop_app_icon,
    });
  } catch (err) {
    console.error('[ExtractIpa] Failed to parse app metadata:', err);
    return Response.json({ success: false, reason: 'parse_failed' });
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
};

export const config: Config = {
  path: '/api/extract-ipa-metadata',
};
