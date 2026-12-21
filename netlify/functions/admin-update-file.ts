// Netlify Function: Admin endpoint to update metadata, replace image, or remove image
// for a Backblaze B2 build via its metadata.json sidecar (preserving the original fileId).
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2GetFileInfo,
  b2DeleteFileVersion,
  getBuildFolderPrefix,
  readSidecarMetadata,
  writeSidecarMetadata,
  decodeFileInfo,
} from '../lib/b2Auth';

function extractIconFileId(iconUrl?: string): string | null {
  if (!iconUrl) return null;
  if (iconUrl.includes('id=')) {
    return iconUrl.split('id=')[1]?.split('&')[0] || null;
  }
  return null;
}

export default async (req: Request) => {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let fileId: unknown,
    name: unknown,
    appName: unknown,
    bundleId: unknown,
    bundleVersion: unknown,
    buildNumber: unknown,
    uploadType: unknown,
    expiresAt: unknown,
    removeImage: unknown,
    newIconUrl: unknown,
    description: unknown;

  try {
    const body = await req.json();
    fileId = body?.fileId;
    name = body?.name;
    appName = body?.appName;
    bundleId = body?.bundleId;
    bundleVersion = body?.bundleVersion;
    buildNumber = body?.buildNumber;
    uploadType = body?.uploadType;
    expiresAt = body?.expiresAt;
    removeImage = body?.removeImage;
    newIconUrl = body?.newIconUrl;
    description = body?.description;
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
    console.error('[AdminUpdate] B2 auth error:', err);
    return new Response('Server auth error', { status: 500 });
  }

  try {
    const file = await b2GetFileInfo(auth, fileId);
    if (!file || file.action === 'hide') {
      return new Response('File not found in Backblaze B2', { status: 404 });
    }

    const buildPrefix = getBuildFolderPrefix(file.fileName);
    const existingSidecar = (await readSidecarMetadata(auth, bucket.bucketId, buildPrefix)) || {};
    const currentProps = { ...decodeFileInfo(file.fileInfo), ...existingSidecar };
    const oldIconUrl = currentProps.builddrop_app_icon;

    const updates: Record<string, string | undefined> = {};

    if (typeof name === 'string' && name.trim()) {
      updates.builddrop_display_name = name.trim().slice(0, 255);
    }
    if (typeof appName === 'string') updates.builddrop_app_name = appName.slice(0, 100);
    if (typeof bundleId === 'string') updates.builddrop_bundle_id = bundleId.slice(0, 100);
    if (typeof bundleVersion === 'string') updates.builddrop_bundle_version = bundleVersion.slice(0, 50);
    if (typeof buildNumber === 'string') updates.builddrop_build_number = buildNumber.slice(0, 50);
    if (typeof description === 'string') {
      updates.builddrop_description = description.trim() ? description.trim().slice(0, 30000) : undefined;
    }

    if (uploadType === 'PRIVATE' || uploadType === 'NORMAL') {
      updates.builddrop_upload_type = uploadType;
    }

    const resolvedUploadType = updates.builddrop_upload_type || currentProps.builddrop_upload_type;
    if (resolvedUploadType === 'PRIVATE') {
      updates.vidsetu_expires_at = undefined;
    } else if (typeof expiresAt === 'number' || typeof expiresAt === 'string') {
      updates.vidsetu_expires_at = expiresAt.toString();
    }

    if (removeImage) {
      updates.builddrop_app_icon = undefined;
      const oldIconId = extractIconFileId(oldIconUrl);
      if (oldIconId) {
        const iconInfo = await b2GetFileInfo(auth, oldIconId).catch(() => null);
        if (iconInfo) {
          await b2DeleteFileVersion(auth, iconInfo.fileId, iconInfo.fileName);
        }
      }
    } else if (typeof newIconUrl === 'string' && newIconUrl) {
      updates.builddrop_app_icon = newIconUrl.slice(0, 200);
      if (oldIconUrl && oldIconUrl !== newIconUrl) {
        const oldIconId = extractIconFileId(oldIconUrl);
        if (oldIconId) {
          const iconInfo = await b2GetFileInfo(auth, oldIconId).catch(() => null);
          if (iconInfo) {
            await b2DeleteFileVersion(auth, iconInfo.fileId, iconInfo.fileName);
          }
        }
      }
    }

    const merged = await writeSidecarMetadata(auth, bucket.bucketId, buildPrefix, updates);

    return Response.json({
      success: true,
      file: {
        id: file.fileId,
        name: merged.builddrop_display_name || currentProps.original_name || file.fileName.split('/').pop(),
        properties: { ...currentProps, ...merged },
      },
    });
  } catch (err: any) {
    console.error('[AdminUpdate] Unexpected error:', err);
    return new Response(err?.message || 'Server error', { status: 500 });
  }
};

export const config: Config = {
  path: '/api/admin-update-file',
};
