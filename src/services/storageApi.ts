import { VideoMetadata } from '../types';
import { isVideoFile as isVideoFileType } from '../utils/fileType';
import { getOrCreateUserId } from '../utils/userId';

const STORAGE_KEY_LOCAL_METAS = 'builddrop_local_file_metas';

export const getUploadsFolderName = (): string => {
  return ((import.meta as any).env?.VITE_UPLOADS_FOLDER_NAME || 'BuildDrop_Uploads').trim();
};

export const isTemporaryUpload = (video: Pick<VideoMetadata, 'expiresAt' | 'createdAt'>): boolean => {
  return Boolean(video.expiresAt) && video.expiresAt < video.createdAt + 10 * 24 * 60 * 60 * 1000;
};

// Same-origin download URL, proxied through our own Edge Function (/api/download-file)
// which streams directly from Backblaze B2 with full Range support.
export const getDirectDownloadUrl = (fileId: string, fileName: string): string => {
  const params = new URLSearchParams({ id: fileId, name: fileName });
  return `/api/download-file?${params.toString()}`;
};

export async function fetchBlobWithProgress(
  url: string,
  init: RequestInit = {},
  onProgress?: (loadedBytes: number, totalBytes: number) => void,
  expectedSize?: number
): Promise<Blob> {
  const res = await fetch(url, init);

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(detail || `Download failed (HTTP ${res.status})`);
  }

  const contentType = res.headers.get('Content-Type') || '';
  if (contentType.includes('text/html')) {
    throw new Error(
      'The download endpoint returned a web page instead of the file. If you are running this app with "npm run dev" locally, use "netlify dev" instead (or test on the deployed site).'
    );
  }

  if (!res.body || !onProgress) {
    return await res.blob();
  }

  const contentLength = +(res.headers.get('Content-Length') || 0);
  const totalBytes = contentLength > 0 ? contentLength : expectedSize || 0;
  const reader = res.body.getReader();
  let receivedBytes = 0;
  const chunks: Uint8Array[] = [];

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      receivedBytes += value.length;
      onProgress(receivedBytes, totalBytes);
    }
  }

  return new Blob(chunks as any, { type: contentType || 'application/octet-stream' });
}

export async function fetchJson<T = any>(url: string, init: RequestInit = {}, label: string): Promise<T> {
  const res = await fetch(url, init);
  const viteDevHint =
    'If you are running this app with "npm run dev" locally, use "netlify dev" instead (or test on the deployed site) - this endpoint is a Netlify Function and does not exist under plain Vite dev.';

  const contentType = res.headers.get('Content-Type') || '';
  if (contentType.includes('text/html')) {
    throw new Error(`${label} returned a web page instead of data. ${viteDevHint}`);
  }

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    if (res.status === 404 && !detail) {
      throw new Error(`${label} failed: endpoint not found (HTTP 404). ${viteDevHint}`);
    }
    throw new Error(detail || `${label} failed (HTTP ${res.status})`);
  }

  return res.json();
}

export function normalizeAppIconUrl(rawIcon?: string): string | undefined {
  if (!rawIcon || rawIcon.startsWith('data:image/') || rawIcon.startsWith('/api/download-file')) {
    return rawIcon;
  }
  return rawIcon;
}

export class StorageApiService {
  public isVideoFile(file: any): boolean {
    return isVideoFileType(file?.name || '', file?.mimeType);
  }

  private mapStorageFile(file: any, folderIdHint?: string): VideoMetadata {
    const appProps = { ...file.appProperties, ...file.properties };
    const localCache = this.getLocalMetadataCache();
    const fallbackLocal = localCache[file.id] || {};

    const uploadType = (appProps.builddrop_upload_type ||
      (appProps.folderName === 'Private_BuildDrop_Uploads' ? 'PRIVATE' : 'NORMAL')) as
      | 'NORMAL'
      | 'PRIVATE';
    const isPrivate = uploadType === 'PRIVATE';

    const hasExplicitExpiration =
      !isPrivate && Boolean(appProps.vidsetu_expires_at || fallbackLocal.expiresAt);
    const createdAt = parseInt(
      appProps.vidsetu_created_at ||
        fallbackLocal.createdAt ||
        new Date(file.createdTime || Date.now()).getTime(),
      10
    );
    const expiresAt = hasExplicitExpiration
      ? parseInt(appProps.vidsetu_expires_at || fallbackLocal.expiresAt, 10)
      : createdAt + 10 * 365 * 24 * 60 * 60 * 1000;
    const isExpired = !isPrivate && hasExplicitExpiration && Date.now() > expiresAt;

    const rawAppIcon = normalizeAppIconUrl(appProps.builddrop_app_icon || fallbackLocal.appIcon);

    const meta: VideoMetadata = {
      id: file.id,
      driveFileId: file.id,
      shortCode: appProps.builddrop_short_code || file.shortCode || fallbackLocal.shortCode,
      name: appProps.builddrop_display_name || file.name,
      originalFileName: appProps.original_name || file.name,
      size: parseInt(file.size || '0', 10),
      mimeType: file.mimeType || 'application/octet-stream',
      createdAt,
      expiresAt,
      isExpired,
      uploadType,
      thumbnailLink: file.thumbnailLink,
      webContentLink: getDirectDownloadUrl(file.id, appProps.original_name || file.name),
      driveFolderId: folderIdHint,
      appName: appProps.builddrop_app_name || fallbackLocal.appName,
      bundleId: appProps.builddrop_bundle_id || fallbackLocal.bundleId,
      bundleVersion: appProps.builddrop_bundle_version || fallbackLocal.bundleVersion,
      buildNumber: appProps.builddrop_build_number || fallbackLocal.buildNumber || '1',
      appIcon: rawAppIcon,
      description: appProps.builddrop_description || fallbackLocal.description,
    };

    this.cacheVideoMetadata(meta);
    return meta;
  }

  public async getVideoMetadata(fileId: string): Promise<VideoMetadata> {
    let file: any = null;
    let lastServerError: string | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(`/api/get-metadata?id=${encodeURIComponent(fileId)}`);
        if (res.ok) {
          file = await res.json();
          lastServerError = null;
          break;
        } else if (res.status === 404) {
          throw new Error('This file has been removed or deleted from storage.');
        } else {
          const detail = await res.text().catch(() => '');
          lastServerError = detail ? `HTTP ${res.status}: ${detail.slice(0, 140)}` : `HTTP ${res.status}`;
        }
      } catch (err: any) {
        if (err?.message?.includes('removed or deleted')) {
          throw err;
        }
        lastServerError = err?.message || 'Network error';
        console.warn('Server get-metadata endpoint fetch warning:', err);
      }
      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    if (!file || !file.id) {
      const localCache = this.getLocalMetadataCache();
      const cached = localCache[fileId];

      if (cached && cached.name) {
        file = {
          id: fileId,
          name: cached.name,
          size: cached.size?.toString() || '0',
          mimeType: cached.mimeType || 'application/octet-stream',
          createdTime: new Date(cached.createdAt || Date.now()).toISOString(),
          thumbnailLink: cached.thumbnailLink,
          properties: {
            vidsetu_created_at: cached.createdAt?.toString(),
            vidsetu_expires_at: cached.expiresAt?.toString(),
            original_name: cached.originalFileName || cached.name,
            builddrop_description: cached.description,
          },
        };
      } else {
        throw new Error(
          lastServerError
            ? `Unable to load file metadata (${lastServerError}). Please refresh and try again.`
            : 'Unable to load file metadata. Please refresh and try again.'
        );
      }
    }

    if (file.trashed) {
      throw new Error('This file has been removed or deleted from storage.');
    }

    return this.mapStorageFile(file);
  }

  public async consumeTemporaryDownload(fileId: string): Promise<void> {
    try {
      const res = await fetch('/api/consume-download', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId }),
      });
      if (!res.ok) {
        console.warn('Failed to delete file from Backblaze B2:', res.status, await res.text());
        return;
      }
    } catch (err) {
      console.warn('Failed to reach delete endpoint:', err);
      return;
    }

    this.removeCachedMetadata(fileId);
  }

  public getLocalMetadataCache(): Record<string, Partial<VideoMetadata>> {
    const raw = localStorage.getItem(STORAGE_KEY_LOCAL_METAS);
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  public cacheVideoMetadata(meta: VideoMetadata): void {
    const cache = this.getLocalMetadataCache();
    cache[meta.driveFileId] = {
      id: meta.id,
      driveFileId: meta.driveFileId,
      shortCode: meta.shortCode,
      name: meta.name,
      originalFileName: meta.originalFileName,
      size: meta.size,
      mimeType: meta.mimeType,
      createdAt: meta.createdAt,
      expiresAt: meta.expiresAt,
      thumbnailLink: meta.thumbnailLink,
      appName: meta.appName,
      bundleId: meta.bundleId,
      bundleVersion: meta.bundleVersion,
      buildNumber: meta.buildNumber,
      appIcon: meta.appIcon,
      uploadType: meta.uploadType,
      userId: meta.userId || getOrCreateUserId(),
      description: meta.description,
    };
    localStorage.setItem(STORAGE_KEY_LOCAL_METAS, JSON.stringify(cache));
  }

  public removeCachedMetadata(fileId: string): void {
    const cache = this.getLocalMetadataCache();
    delete cache[fileId];
    localStorage.setItem(STORAGE_KEY_LOCAL_METAS, JSON.stringify(cache));
  }
}

export const storageApi = new StorageApiService();
