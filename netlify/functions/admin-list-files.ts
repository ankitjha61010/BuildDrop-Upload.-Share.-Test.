// Netlify Function: Admin endpoint to list all BuildDrop files stored in Backblaze B2.
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2ListFileVersions,
  getBuildFolderPrefix,
  decodeFileInfo,
} from '../lib/b2Auth';

export default async (req: Request) => {
  if (req.method !== 'GET' && req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let auth;
  let bucket;
  try {
    auth = await getB2Auth();
    bucket = await resolveB2Bucket(auth);
  } catch (err) {
    console.error('[AdminList] B2 auth error:', err);
    return new Response('Server auth error', { status: 500 });
  }

  try {
    const allVersions = await b2ListFileVersions(auth, bucket.bucketId);
    const activeFiles = allVersions.filter((f) => f.action === 'upload');

    // Fetch any metadata.json sidecars in parallel so admin sees updated metadata
    const sidecarFiles = activeFiles.filter((f) => f.fileName.endsWith('/metadata.json'));
    const sidecarByPrefix = new Map<string, Record<string, string>>();

    await Promise.all(
      sidecarFiles.map(async (sf) => {
        try {
          const res = await fetch(
            `${auth.downloadUrl}/b2api/v2/b2_download_file_by_id?fileId=${encodeURIComponent(sf.fileId)}`,
            { headers: { Authorization: auth.authorizationToken } }
          );
          if (res.ok) {
            const data = await res.json();
            sidecarByPrefix.set(getBuildFolderPrefix(sf.fileName), data);
          }
        } catch {}
      })
    );

    const buildFiles = activeFiles.filter((file) => {
      if (file.fileName.startsWith('_shortlinks/')) return false;
      const baseName = file.fileName.split('/').pop() || '';
      if (baseName === 'metadata.json') return false;
      if (baseName.startsWith('icon_') && file.contentType.startsWith('image/')) return false;

      const props = decodeFileInfo(file.fileInfo);
      return Boolean(
        props.builddrop_upload_type ||
          props.vidsetu_created_at ||
          props.original_name ||
          props.builddrop_app_name ||
          file.fileName.startsWith('BuildDrop_Uploads/') ||
          file.fileName.startsWith('Private_BuildDrop_Uploads/')
      );
    });

    const mappedFiles = buildFiles.map((file) => {
      const buildPrefix = getBuildFolderPrefix(file.fileName);
      const sidecar = sidecarByPrefix.get(buildPrefix) || {};
      const props = { ...decodeFileInfo(file.fileInfo), ...sidecar };

      const isPrivatePrefix = file.fileName.startsWith('Private_BuildDrop_Uploads/');
      const uploadType =
        props.builddrop_upload_type || (isPrivatePrefix ? 'PRIVATE' : 'NORMAL');
      const folderName =
        uploadType === 'PRIVATE' ? 'Private_BuildDrop_Uploads' : 'BuildDrop_Uploads';

      const createdAt = parseInt(
        props.vidsetu_created_at || String(file.uploadTimestamp || Date.now()),
        10
      );
      const expiresAt = parseInt(
        props.vidsetu_expires_at || String(createdAt + 12 * 24 * 60 * 60 * 1000),
        10
      );

      const baseName = file.fileName.split('/').pop() || file.fileName;
      const displayName = props.builddrop_display_name || props.original_name || baseName;

      return {
        id: file.fileId,
        driveFileId: file.fileId,
        shortCode: props.builddrop_short_code || undefined,
        name: displayName,
        originalFileName: props.original_name || baseName,
        size: file.contentLength || 0,
        mimeType: file.contentType || 'application/octet-stream',
        createdAt,
        expiresAt,
        isExpired: uploadType !== 'PRIVATE' && Date.now() > expiresAt,
        folderName,
        appName: props.builddrop_app_name || '',
        bundleId: props.builddrop_bundle_id || '',
        bundleVersion: props.builddrop_bundle_version || '',
        buildNumber: props.builddrop_build_number || '',
        appIcon: props.builddrop_app_icon || '',
        description: props.builddrop_description || '',
      };
    });

    // Sort newest first
    mappedFiles.sort((a, b) => b.createdAt - a.createdAt);

    return Response.json({ success: true, files: mappedFiles });
  } catch (err: any) {
    console.error('[AdminList] Unexpected error:', err);
    return new Response(err?.message || 'Server error', { status: 500 });
  }
};

export const config: Config = {
  path: '/api/admin-list-files',
};
