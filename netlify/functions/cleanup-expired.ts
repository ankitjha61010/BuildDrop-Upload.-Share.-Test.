// Netlify Scheduled Function: runs automatically once a day (cron @daily) to delete
// any uploaded files from Backblaze B2 whose expiration timestamp (1 month / 30 days) has passed.
// IMPORTANT: Excludes PRIVATE builds (Private_BuildDrop_Uploads) - PRIVATE builds NEVER expire.
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2ListFileVersions,
  getBuildFolderPrefix,
  deleteBuildPrefix,
  readSidecarMetadata,
  deleteShortLink,
  decodeFileInfo,
} from '../lib/b2Auth';

export default async () => {
  console.log('[Cleanup] Running automated expired files cleanup on Backblaze B2...');

  let auth;
  let bucket;
  try {
    auth = await getB2Auth();
    bucket = await resolveB2Bucket(auth);
  } catch (err) {
    console.error('[Cleanup] B2 auth error:', err);
    return new Response('Server auth failed', { status: 500 });
  }

  const now = Date.now();
  let deletedCount = 0;

  try {
    const allVersions = await b2ListFileVersions(auth, bucket.bucketId);
    const activeFiles = allVersions.filter((f) => f.action === 'upload');

    for (const file of activeFiles) {
      if (file.fileName.startsWith('_shortlinks/')) continue;
      const baseName = file.fileName.split('/').pop() || '';
      if (baseName === 'metadata.json' || (baseName.startsWith('icon_') && file.contentType.startsWith('image/'))) {
        continue;
      }

      const props = decodeFileInfo(file.fileInfo);
      if (
        props.builddrop_upload_type === 'PRIVATE' ||
        file.fileName.startsWith('Private_BuildDrop_Uploads/')
      ) {
        continue;
      }

      const expiresAtStr = props.vidsetu_expires_at;
      if (!expiresAtStr) continue;

      const expiresAt = parseInt(expiresAtStr, 10);
      if (!isNaN(expiresAt) && expiresAt <= now) {
        console.log(`[Cleanup] Deleting expired build "${file.fileName}" (ID: ${file.fileId})`);
        const buildPrefix = getBuildFolderPrefix(file.fileName);
        if (buildPrefix) {
          const sidecar = await readSidecarMetadata(auth, bucket.bucketId, buildPrefix).catch(() => null);
          if (sidecar?.builddrop_short_code) {
            await deleteShortLink(auth, bucket.bucketId, sidecar.builddrop_short_code).catch(() => {});
          }
          await deleteBuildPrefix(auth, bucket.bucketId, buildPrefix);
          deletedCount++;
        }
      }
    }

    console.log(`[Cleanup] Completed. Deleted ${deletedCount} expired build(s) from Backblaze B2.`);
    return Response.json({ success: true, deletedCount });
  } catch (err: any) {
    console.error('[Cleanup] Error during cleanup:', err);
    return new Response(err?.message || 'Cleanup error', { status: 500 });
  }
};

export const config: Config = {
  schedule: '@daily',
};
