// Netlify Function: Admin endpoint to purge hidden/stale file versions and unfinished
// large file uploads in Backblaze B2.
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2ListFileVersions,
  b2DeleteFileVersion,
} from '../lib/b2Auth';

export default async (req: Request) => {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  let auth;
  let bucket;
  try {
    auth = await getB2Auth();
    bucket = await resolveB2Bucket(auth);
  } catch (err) {
    console.error('[EmptyTrash] B2 auth error:', err);
    return new Response('Server auth error', { status: 500 });
  }

  try {
    const versions = await b2ListFileVersions(auth, bucket.bucketId);
    let purgedCount = 0;

    // Delete any hidden file markers
    for (const v of versions) {
      if (v.action === 'hide') {
        const ok = await b2DeleteFileVersion(auth, v.fileId, v.fileName);
        if (ok) purgedCount++;
      }
    }

    // Cancel any unfinished large files older than 1 hour
    const unfinishedRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_unfinished_large_files`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ bucketId: bucket.bucketId, maxFileCount: 100 }),
    });

    if (unfinishedRes.ok) {
      const unfinishedData = await unfinishedRes.json();
      const cutoff = Date.now() - 60 * 60 * 1000;
      for (const f of unfinishedData.files || []) {
        if ((f.uploadTimestamp || 0) < cutoff) {
          await fetch(`${auth.apiUrl}/b2api/v2/b2_cancel_large_file`, {
            method: 'POST',
            headers: {
              Authorization: auth.authorizationToken,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ fileId: f.fileId }),
          }).catch(() => {});
          purgedCount++;
        }
      }
    }

    return Response.json({
      success: true,
      purgedCount,
      message: `Backblaze B2 storage purged (${purgedCount} stale item(s) removed).`,
    });
  } catch (err: any) {
    console.error('[EmptyTrash] Unexpected error:', err);
    return new Response(err?.message || 'Server error', { status: 500 });
  }
};

export const config: Config = {
  path: '/api/admin-empty-trash',
};
