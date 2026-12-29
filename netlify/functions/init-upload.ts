// Initializes a direct-to-Backblaze-B2 upload session (single-part for <= 8 MB, or
// B2 Large File multi-part for > 8 MB up to 12 GB) using the site owner's B2 credentials.
// The browser uploads file bytes directly to Backblaze B2's uploadUrl so multi-GB files
// never pass through Netlify Functions.
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2UploadSmallFile,
  writeSidecarMetadata,
} from '../lib/b2Auth';

const MAX_FILE_SIZE_BYTES = 12 * 1024 * 1024 * 1024; // 12 GB
const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB (must be >= 5 MB for B2 large file parts)

function getUploadsFolderName(requestedName?: string): string {
  if (requestedName === 'Private_BuildDrop_Uploads' || requestedName === 'BuildDrop_Uploads') {
    return requestedName;
  }
  return (process.env.VITE_UPLOADS_FOLDER_NAME || 'BuildDrop_Uploads').trim();
}

function sanitizePathSegment(value: string, fallback: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.+/g, '.');
  return cleaned || fallback;
}

export default async (req: Request) => {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let fileName: unknown,
    mimeType: unknown,
    fileSize: unknown,
    appName: unknown,
    bundleId: unknown,
    bundleVersion: unknown,
    buildNumber: unknown,
    appIcon: unknown,
    targetFolder: unknown,
    userId: unknown,
    description: unknown,
    expirationDays: unknown;

  try {
    const body = await req.json();
    fileName = body?.fileName;
    mimeType = body?.mimeType;
    fileSize = body?.fileSize;
    appName = body?.appName;
    bundleId = body?.bundleId;
    bundleVersion = body?.bundleVersion;
    buildNumber = body?.buildNumber;
    appIcon = body?.appIcon;
    targetFolder = body?.targetFolder;
    userId = body?.userId;
    description = body?.description;
    expirationDays = body?.expirationDays;
  } catch {
    return new Response('Invalid JSON body', { status: 400 });
  }

  if (!fileName || typeof fileName !== 'string') {
    return new Response('Missing fileName', { status: 400 });
  }
  if (typeof fileSize !== 'number' || fileSize <= 0) {
    return new Response('Missing or invalid fileSize', { status: 400 });
  }
  if (fileSize > MAX_FILE_SIZE_BYTES) {
    return new Response('File exceeds the 12 GB maximum', { status: 413 });
  }

  let auth;
  let bucket;
  try {
    auth = await getB2Auth();
    bucket = await resolveB2Bucket(auth);
  } catch (err: any) {
    console.error('[InitUpload] Backblaze B2 auth/bucket error:', err);
    return new Response(err?.message || 'Backblaze B2 not configured', { status: 500 });
  }

  const allowedDays = [3, 12, 30];
  const resolvedDays =
    typeof expirationDays === 'number' && allowedDays.includes(expirationDays) ? expirationDays : 30;
  const createdAt = Date.now();
  const expiresAt = createdAt + resolvedDays * 24 * 60 * 60 * 1000;
  const rootFolder = getUploadsFolderName(typeof targetFolder === 'string' ? targetFolder : undefined);
  const resolvedUserId = sanitizePathSegment(
    typeof userId === 'string' && userId.trim() ? userId.trim() : 'user_default',
    'user_default'
  );
  const safeFileName = fileName.replace(/[/\\]/g, '_');
  const buildPrefix = `${rootFolder}/${resolvedUserId}/build_${createdAt}/`;
  const b2FileName = `${buildPrefix}${safeFileName}`;
  const resolvedMimeType = typeof mimeType === 'string' && mimeType ? mimeType : 'application/octet-stream';
  const uploadTypeStr = targetFolder === 'Private_BuildDrop_Uploads' ? 'PRIVATE' : 'NORMAL';

  // B2 fileInfo supports up to 10 keys. Keep within 10 keys.
  const fileInfo: Record<string, string> = {
    vidsetu_created_at: createdAt.toString(),
    original_name: fileName.slice(0, 255),
    builddrop_upload_type: uploadTypeStr,
  };

  if (uploadTypeStr === 'NORMAL') {
    fileInfo.vidsetu_expires_at = expiresAt.toString();
  }
  if (typeof appName === 'string' && appName) fileInfo.builddrop_app_name = appName.slice(0, 100);
  if (typeof bundleId === 'string' && bundleId) fileInfo.builddrop_bundle_id = bundleId.slice(0, 100);
  if (typeof bundleVersion === 'string' && bundleVersion) fileInfo.builddrop_bundle_version = bundleVersion.slice(0, 50);
  if (typeof buildNumber === 'string' && buildNumber) fileInfo.builddrop_build_number = buildNumber.slice(0, 50);
  if (typeof description === 'string' && description.trim()) {
    const trimmedDesc = description.trim().slice(0, 30000);
    // Store full description (up to 30,000 chars) in metadata.json sidecar to avoid B2's 7,000-byte fileInfo limit
    await writeSidecarMetadata(auth, bucket.bucketId, buildPrefix, {
      builddrop_description: trimmedDesc,
    }).catch((err) => {
      console.warn('[InitUpload] Failed to write description sidecar:', err);
    });
  }

  // Upload base64 app icon into the same build folder in B2
  if (typeof appIcon === 'string' && appIcon) {
    if (appIcon.startsWith('data:image/')) {
      const match = appIcon.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (match) {
        try {
          const iconBytes = new Uint8Array(Buffer.from(match[2], 'base64'));
          const iconFileName = `${buildPrefix}icon_${createdAt}.png`;
          const iconFile = await b2UploadSmallFile(auth, bucket.bucketId, iconFileName, match[1], iconBytes);
          fileInfo.builddrop_app_icon = `/api/download-file?id=${iconFile.fileId}&inline=1`;
        } catch (err) {
          console.warn('[InitUpload] Failed to upload app icon to B2:', err);
        }
      }
    } else if (appIcon.length <= 200) {
      fileInfo.builddrop_app_icon = appIcon;
    }
  }

  // Single-part upload for files <= CHUNK_SIZE (B2 large files require >= 2 parts of >= 5 MB)
  if (fileSize <= CHUNK_SIZE) {
    const urlRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_url`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bucketId: bucket.bucketId }),
    });

    if (!urlRes.ok) {
      const detail = await urlRes.text().catch(() => '');
      console.error('[InitUpload] B2 get_upload_url failed:', urlRes.status, detail);
      return Response.json(
        { error: 'INIT_FAILED', message: `Failed to initialize Backblaze B2 upload: ${detail || urlRes.statusText}` },
        { status: 502 }
      );
    }

    const urlData = await urlRes.json();
    return Response.json({
      mode: 'single',
      uploadUrl: urlData.uploadUrl,
      uploadAuthToken: urlData.authorizationToken,
      b2FileName,
      fileInfo,
    });
  }

  // Multi-part Large File upload for files > CHUNK_SIZE
  const encodedFileInfo: Record<string, string> = {};
  for (const [k, v] of Object.entries(fileInfo)) {
    encodedFileInfo[k] = encodeURIComponent(v);
  }

  const startRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_start_large_file`, {
    method: 'POST',
    headers: {
      Authorization: auth.authorizationToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      bucketId: bucket.bucketId,
      fileName: b2FileName,
      contentType: resolvedMimeType,
      fileInfo: encodedFileInfo,
    }),
  });

  if (!startRes.ok) {
    const detail = await startRes.text().catch(() => '');
    console.error('[InitUpload] B2 start_large_file failed:', startRes.status, detail);
    if (startRes.status === 403 || startRes.status === 507 || /cap_exceeded|storage|quota/i.test(detail)) {
      return Response.json(
        {
          error: 'STORAGE_FULL',
          message: 'Backblaze B2 storage cap reached. Please wait while expired builds clean up, or check your B2 account limits.',
        },
        { status: 507 }
      );
    }
    return Response.json(
      { error: 'INIT_FAILED', message: `Failed to start B2 large file upload: ${detail || startRes.statusText}` },
      { status: 502 }
    );
  }

  const startData = await startRes.json();
  const largeFileId: string = startData.fileId;

  const partUrlRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_part_url`, {
    method: 'POST',
    headers: {
      Authorization: auth.authorizationToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fileId: largeFileId }),
  });

  if (!partUrlRes.ok) {
    const detail = await partUrlRes.text().catch(() => '');
    console.error('[InitUpload] B2 get_upload_part_url failed:', partUrlRes.status, detail);
    return Response.json(
      { error: 'INIT_FAILED', message: `Failed to get B2 upload part URL: ${detail || partUrlRes.statusText}` },
      { status: 502 }
    );
  }

  const partUrlData = await partUrlRes.json();

  return Response.json({
    mode: 'multipart',
    fileId: largeFileId,
    uploadUrl: partUrlData.uploadUrl,
    uploadAuthToken: partUrlData.authorizationToken,
    b2FileName,
    fileInfo,
  });
};

export const config: Config = {
  path: '/api/init-upload',
};
