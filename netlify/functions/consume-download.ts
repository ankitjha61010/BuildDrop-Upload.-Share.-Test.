// Deletes a build file and its entire build folder (icon + metadata sidecar + short link) from Backblaze B2.
import type { Config } from '@netlify/functions';
import {
  getB2Auth,
  resolveB2Bucket,
  b2GetFileInfo,
  getBuildFolderPrefix,
  deleteBuildPrefix,
  readSidecarMetadata,
  deleteShortLink,
  decodeFileInfo,
} from '../lib/b2Auth';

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

  try {
    const auth = await getB2Auth();
    const bucket = await resolveB2Bucket(auth);

    const file = await b2GetFileInfo(auth, fileId);
    if (!file || file.action === 'hide') {
      return Response.json({ success: true, alreadyDeleted: true });
    }

    const props = decodeFileInfo(file.fileInfo);
    const isBuildDropFile = Boolean(
      props.builddrop_upload_type ||
        props.vidsetu_created_at ||
        props.original_name ||
        props.vidsetu_expires_at ||
        file.fileName.startsWith('BuildDrop_Uploads/') ||
        file.fileName.startsWith('Private_BuildDrop_Uploads/')
    );

    if (!isBuildDropFile) {
      return new Response('This file is not managed by Build Drop Air and cannot be deleted', { status: 403 });
    }

    const buildPrefix = getBuildFolderPrefix(file.fileName);
    if (buildPrefix) {
      const sidecar = await readSidecarMetadata(auth, bucket.bucketId, buildPrefix).catch(() => null);
      if (sidecar?.builddrop_short_code) {
        await deleteShortLink(auth, bucket.bucketId, sidecar.builddrop_short_code).catch(() => {});
      }
      await deleteBuildPrefix(auth, bucket.bucketId, buildPrefix);
    }

    return Response.json({ success: true });
  } catch (err: any) {
    console.error('[ConsumeDownload] Delete error:', err);
    return new Response(err?.message || 'Failed to delete file from Backblaze B2', { status: 502 });
  }
};

export const config: Config = {
  path: '/api/consume-download',
};
