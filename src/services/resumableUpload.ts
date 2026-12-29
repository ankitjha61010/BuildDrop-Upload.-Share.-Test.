import { storageApi, fetchJson, normalizeAppIconUrl } from './storageApi';
import { UploadProgressInfo, VideoMetadata, UploadStatus } from '../types';
import { TransferSpeedTracker } from '../utils/transferSpeed';
import { getOrCreateUserId } from '../utils/userId';

export const MAX_FILE_SIZE_BYTES = 12 * 1024 * 1024 * 1024; // 12 GB exactly
export const CHUNK_SIZE = 8 * 1024 * 1024; // 8 MB chunk size (>= 5 MB minimum for B2 large file parts)
export const MAX_CONCURRENT_PARTS = 6; // Parallel B2 part upload streams
export const EXPIRATION_DURATION_MS = 30 * 24 * 60 * 60 * 1000; // 1 Month (30 days / 720 hours) in milliseconds
const MAX_CLIENT_PARSE_BYTES = 250 * 1024 * 1024; // 250 MB

export interface ExtractedAppMeta {
  appName?: string;
  bundleId?: string;
  bundleVersion?: string;
  buildNumber?: string;
  appIcon?: string;
}

export interface ResumableUploadOptions {
  file: File;
  onProgress?: (progress: UploadProgressInfo) => void;
  targetFolder?: string;
  description?: string;
  expirationDays?: number;
  extractedMeta?: ExtractedAppMeta;
}

interface InitUploadResponse {
  mode: 'single' | 'multipart';
  fileId?: string;
  uploadUrl: string;
  uploadAuthToken: string;
  b2FileName: string;
  fileInfo: Record<string, string>;
}

async function computeBlobSha1Hex(blob: Blob): Promise<string> {
  const buffer = await blob.arrayBuffer();
  const hashBuffer = await crypto.subtle.digest('SHA-1', buffer);
  const hashArray = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < hashArray.length; i++) {
    hex += hashArray[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export class ResumableUploader {
  private file: File;
  private onProgress?: (progress: UploadProgressInfo) => void;
  private targetFolder?: string;
  private description?: string;
  private expirationDays: number = 30;
  private uploadMode: 'single' | 'multipart' = 'single';
  private b2FileId: string | null = null;
  private uploadUrl: string | null = null;
  private uploadAuthToken: string | null = null;
  private b2FileName: string = '';
  private fileInfo: Record<string, string> = {};
  private partSha1Array: string[] = [];
  private completedParts: Set<number> = new Set();
  private partLoadedBytes: Map<number, number> = new Map();
  private isPaused: boolean = false;
  private isCancelled: boolean = false;
  private currentByte: number = 0;
  private speedTracker: TransferSpeedTracker = new TransferSpeedTracker();
  private activeXHRs: Set<XMLHttpRequest> = new Set();

  private extractedMeta: {
    appName?: string;
    bundleId?: string;
    bundleVersion?: string;
    buildNumber?: string;
    appIcon?: string;
  } = {};

  constructor(options: ResumableUploadOptions) {
    this.file = options.file;
    this.onProgress = options.onProgress;
    this.targetFolder = options.targetFolder;
    this.description = options.description;
    if (options.expirationDays) {
      this.expirationDays = options.expirationDays;
    }
    if (options.extractedMeta) {
      this.extractedMeta = options.extractedMeta;
    }
  }

  public validateFile(): { valid: boolean; error?: string } {
    if (!this.file) {
      return { valid: false, error: 'No file selected.' };
    }

    if (this.file.size > MAX_FILE_SIZE_BYTES) {
      return {
        valid: false,
        error: `Maximum file size is 12 GB. Your file is ${(this.file.size / (1024 * 1024 * 1024)).toFixed(2)} GB.`,
      };
    }

    return { valid: true };
  }

  public async start(): Promise<VideoMetadata> {
    const validation = this.validateFile();
    if (!validation.valid) {
      throw new Error(validation.error);
    }

    this.isCancelled = false;
    this.isPaused = false;
    this.partSha1Array = [];
    this.completedParts.clear();
    this.partLoadedBytes.clear();
    this.activeXHRs.clear();
    this.notifyProgress('preparing', 0, 0, 0, 0);

    // Extract app logo, name, bundleId, version, buildNumber client-side (skip huge files to prevent mobile OOM)
    const hasPreExtractedMeta = Boolean(
      this.extractedMeta.appName ||
        this.extractedMeta.bundleId ||
        this.extractedMeta.bundleVersion ||
        this.extractedMeta.appIcon
    );
    if (!hasPreExtractedMeta && /\.(ipa|apk)$/i.test(this.file.name) && this.file.size <= MAX_CLIENT_PARSE_BYTES) {
      try {
        const parserModule = await import('app-info-parser/dist/app-info-parser.js');
        const AppInfoParserModule =
          parserModule.default || (parserModule as any).AppInfoParser || (window as any).AppInfoParser;
        if (AppInfoParserModule) {
          const parser = new AppInfoParserModule(this.file);
          const info: any = await parser.parse();

          let rawAppName = info.CFBundleDisplayName || info.CFBundleName || info.application?.label;
          if (Array.isArray(rawAppName)) rawAppName = rawAppName[0];
          if (typeof rawAppName === 'object' && rawAppName) rawAppName = rawAppName.value || rawAppName[0];

          const bundleId = info.CFBundleIdentifier || info.package;
          const bundleVersion = info.CFBundleShortVersionString || info.versionName || info.CFBundleVersion;
          const buildNumber =
            info.CFBundleVersion || (info.versionCode ? info.versionCode.toString() : undefined);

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
                  const base64 = Buffer.from(iconBuffer).toString('base64');
                  appIconData = `data:image/png;base64,${base64}`;
                  break;
                }
              } catch {}
            }
          }

          if (!appIconData) {
            let rawIconPaths: any = info?.application?.icon || info?.icon;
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
                      const base64 = Buffer.from(iconBuffer).toString('base64');
                      appIconData = `data:image/png;base64,${base64}`;
                      break;
                    }
                  } catch {}
                }
              }
            }
          }

          if (!appIconData) {
            let rawIcon = info.icon;
            if (rawIcon && typeof rawIcon.then === 'function') {
              rawIcon = await rawIcon;
            }
            if (typeof rawIcon === 'string' && rawIcon.startsWith('data:image/')) {
              appIconData = rawIcon;
            }
          }

          this.extractedMeta = {
            appName: typeof rawAppName === 'string' ? rawAppName : undefined,
            bundleId,
            bundleVersion,
            buildNumber,
            appIcon: appIconData,
          };
        }
      } catch (err) {
        console.warn('Browser app info extraction info:', err);
      }
    }

    const userId = getOrCreateUserId();

    const initRes = await fetchJson<InitUploadResponse>(
      '/api/init-upload',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileName: this.file.name,
          mimeType: this.file.type || 'application/octet-stream',
          fileSize: this.file.size,
          appName: this.extractedMeta.appName,
          bundleId: this.extractedMeta.bundleId,
          bundleVersion: this.extractedMeta.bundleVersion,
          buildNumber: this.extractedMeta.buildNumber,
          appIcon: this.extractedMeta.appIcon,
          targetFolder: this.targetFolder,
          description: this.description,
          expirationDays: this.expirationDays,
          userId,
        }),
      },
      'Starting the upload'
    );

    if (!initRes.uploadUrl || !initRes.uploadAuthToken) {
      throw new Error('Server did not return a valid Backblaze B2 upload URL.');
    }

    this.uploadMode = initRes.mode;
    this.b2FileId = initRes.fileId || null;
    this.uploadUrl = initRes.uploadUrl;
    this.uploadAuthToken = initRes.uploadAuthToken;
    this.b2FileName = initRes.b2FileName;
    this.fileInfo = initRes.fileInfo || {};
    this.currentByte = 0;
    this.speedTracker.reset(0);

    if (this.uploadMode === 'single') {
      return await this.uploadSinglePart();
    }

    return await this.uploadNextChunks();
  }

  private async uploadSinglePart(): Promise<VideoMetadata> {
    const sha1 = await computeBlobSha1Hex(this.file);
    let retries = 0;
    const maxRetries = 4;

    while (retries < maxRetries) {
      if (this.isCancelled) {
        this.notifyProgress('cancelled', 0, 0, 0, 0);
        throw new Error('Upload was cancelled.');
      }

      try {
        const headers: Record<string, string> = {
          Authorization: this.uploadAuthToken!,
          'X-Bz-File-Name': encodeURIComponent(this.b2FileName).replace(/%2F/g, '/'),
          'Content-Type': this.file.type || 'application/octet-stream',
          'X-Bz-Content-Sha1': sha1,
        };

        for (const [k, v] of Object.entries(this.fileInfo)) {
          if (v !== undefined && v !== null) {
            headers[`X-Bz-Info-${k}`] = encodeURIComponent(String(v));
          }
        }

        const result = await this.sendPostWithXHR(this.uploadUrl!, this.file, headers, (loaded) => {
          this.currentByte = Math.min(this.file.size, loaded);
          this.updateMetrics(this.currentByte);
        });
        if (result.status === 200) {
          const b2File = JSON.parse(result.response);
          return await this.completeUpload({
            id: b2File.fileId,
            name: this.fileInfo.original_name || this.file.name,
            size: b2File.contentLength,
            mimeType: b2File.contentType,
            properties: this.fileInfo,
          });
        }

        if (result.status === 507 || /cap_exceeded|storage|quota/i.test(result.response)) {
          throw new Error('Backblaze B2 storage limit reached. Please try again later.');
        }

        throw new Error(`Backblaze B2 upload failed: HTTP ${result.status}`);
      } catch (err: any) {
        retries++;
        if (retries >= maxRetries) {
          this.notifyProgress('failed', this.calculatePercent(), this.currentByte, 0, 0, err.message);
          throw err;
        }
        await new Promise((r) => setTimeout(r, Math.min(1000 * Math.pow(2, retries), 8000)));
      }
    }

    throw new Error('Single-part upload failed after retries.');
  }

  private getTotalUploadedBytes(): number {
    let total = 0;
    for (const bytes of this.partLoadedBytes.values()) {
      total += bytes;
    }
    return Math.min(this.file.size, total);
  }

  private async fetchUploadPartCredentials(): Promise<{ uploadUrl: string; uploadAuthToken: string }> {
    const data = await fetchJson<{ uploadUrl: string; uploadAuthToken: string }>(
      '/api/upload-part-url',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: this.b2FileId }),
      },
      'Allocating parallel upload stream'
    );
    if (!data.uploadUrl || !data.uploadAuthToken) {
      throw new Error('Failed to obtain Backblaze B2 upload part URL.');
    }
    return data;
  }

  private async uploadNextChunks(): Promise<VideoMetadata> {
    const totalParts = Math.ceil(this.file.size / CHUNK_SIZE);
    if (this.partSha1Array.length !== totalParts) {
      this.partSha1Array = new Array(totalParts).fill('');
    }

    const pendingParts: Array<{ partNumber: number; start: number; end: number }> = [];
    for (let i = 0; i < totalParts; i++) {
      const partNumber = i + 1;
      if (!this.completedParts.has(partNumber)) {
        const start = i * CHUNK_SIZE;
        const end = Math.min(start + CHUNK_SIZE, this.file.size);
        pendingParts.push({ partNumber, start, end });
      }
    }

    const workerCount = Math.min(MAX_CONCURRENT_PARTS, Math.max(1, pendingParts.length));
    let queueIndex = 0;

    const runWorker = async (workerIdx: number): Promise<void> => {
      let workerUrl = workerIdx === 0 ? this.uploadUrl : null;
      let workerToken = workerIdx === 0 ? this.uploadAuthToken : null;

      while (queueIndex < pendingParts.length) {
        if (this.isCancelled || this.isPaused) return;

        const part = pendingParts[queueIndex++];
        if (!part) return;

        const chunk = this.file.slice(part.start, part.end);
        const chunkSha1 = await computeBlobSha1Hex(chunk);

        let chunkUploaded = false;
        let retries = 0;
        const maxRetries = 5;

        while (!chunkUploaded && retries < maxRetries) {
          if (this.isCancelled || this.isPaused) return;

          try {
            if (!workerUrl || !workerToken) {
              const creds = await this.fetchUploadPartCredentials();
              workerUrl = creds.uploadUrl;
              workerToken = creds.uploadAuthToken;
            }

            const result = await this.sendPostWithXHR(
              workerUrl,
              chunk,
              {
                Authorization: workerToken,
                'X-Bz-Part-Number': String(part.partNumber),
                'X-Bz-Content-Sha1': chunkSha1,
              },
              (loaded) => {
                this.partLoadedBytes.set(part.partNumber, Math.min(chunk.size, loaded));
                this.currentByte = this.getTotalUploadedBytes();
                this.updateMetrics(this.currentByte);
              }
            );

            if (result.status === 200) {
              this.partSha1Array[part.partNumber - 1] = chunkSha1;
              this.completedParts.add(part.partNumber);
              this.partLoadedBytes.set(part.partNumber, chunk.size);
              this.currentByte = this.getTotalUploadedBytes();
              this.updateMetrics(this.currentByte);
              chunkUploaded = true;
            } else if (result.status === 507 || /cap_exceeded|storage|quota/i.test(result.response)) {
              throw new Error('Backblaze B2 storage limit reached. Please try again later.');
            } else {
              throw new Error(`Backblaze B2 part upload failed: HTTP ${result.status}`);
            }
          } catch (err: any) {
            if (this.isCancelled || this.isPaused) return;
            retries++;
            this.partLoadedBytes.set(part.partNumber, 0);
            workerUrl = null;
            workerToken = null;

            if (retries >= maxRetries) {
              this.notifyProgress('failed', this.calculatePercent(), this.currentByte, 0, 0, err.message);
              throw err;
            }
            await new Promise((r) => setTimeout(r, Math.min(1000 * Math.pow(2, retries), 8000)));
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workerCount }, (_, idx) => runWorker(idx)));

    if (this.isCancelled) {
      this.notifyProgress('cancelled', 0, this.currentByte, 0, 0);
      throw new Error('Upload was cancelled.');
    }

    if (this.isPaused) {
      this.notifyProgress('paused', this.calculatePercent(), this.currentByte, 0, 0);
      return new Promise((resolve, reject) => {
        const checkInterval = setInterval(() => {
          if (this.isCancelled) {
            clearInterval(checkInterval);
            reject(new Error('Upload was cancelled.'));
          } else if (!this.isPaused) {
            clearInterval(checkInterval);
            this.uploadNextChunks().then(resolve).catch(reject);
          }
        }, 300);
      });
    }

    const fileData = await fetchJson<any>(
      '/api/complete-upload',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fileId: this.b2FileId,
          partSha1Array: this.partSha1Array,
        }),
      },
      'Finalizing the upload'
    );

    return await this.completeUpload(fileData);
  }

  private async completeUpload(fileData: any): Promise<VideoMetadata> {
    this.currentByte = this.file.size;
    this.notifyProgress('completed', 100, this.file.size, 0, 0, undefined, fileData.id);

    let finalizeRes = await fetchJson<{ success: boolean; shortCode?: string }>(
      '/api/finalize-upload',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: fileData.id }),
      },
      'Making the upload shareable'
    );

    if (!finalizeRes?.shortCode) {
      try {
        finalizeRes = await fetchJson<{ success: boolean; shortCode?: string }>(
          '/api/finalize-upload',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileId: fileData.id }),
          },
          'Generating short link'
        );
      } catch {
        // Keep fallback
      }
    }

    let extractedIconUrl: string | undefined = undefined;
    if (/\.(ipa|apk)$/i.test(this.file.name) && !this.fileInfo.builddrop_app_icon) {
      try {
        const extractRes = await fetchJson<any>(
          '/api/extract-ipa-metadata',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileId: fileData.id }),
          },
          'Extracting app metadata'
        );
        if (extractRes?.appIconUrl) {
          extractedIconUrl = extractRes.appIconUrl;
        }
      } catch (err) {
        console.warn('IPA/APK metadata extraction warning:', err);
      }
    }

    const appProps = { ...this.fileInfo, ...fileData.properties };

    const rawIcon = extractedIconUrl || appProps.builddrop_app_icon || this.extractedMeta.appIcon;
    const finalIcon = normalizeAppIconUrl(rawIcon);

    const videoMeta: VideoMetadata = {
      id: fileData.id,
      driveFileId: fileData.id,
      shortCode: finalizeRes?.shortCode || appProps.builddrop_short_code,
      name: fileData.name || this.file.name,
      originalFileName: this.file.name,
      size: this.file.size,
      mimeType: fileData.mimeType || this.file.type || 'application/octet-stream',
      createdAt: parseInt(appProps.vidsetu_created_at || Date.now().toString(), 10),
      expiresAt: parseInt(
        appProps.vidsetu_expires_at ||
          (Date.now() + this.expirationDays * 24 * 60 * 60 * 1000).toString(),
        10
      ),
      isExpired: false,
      appName: appProps.builddrop_app_name || this.extractedMeta.appName,
      bundleId: appProps.builddrop_bundle_id || this.extractedMeta.bundleId,
      bundleVersion: appProps.builddrop_bundle_version || this.extractedMeta.bundleVersion,
      buildNumber: appProps.builddrop_build_number || this.extractedMeta.buildNumber || '1',
      appIcon: finalIcon,
      description: appProps.builddrop_description || this.description,
    };

    storageApi.cacheVideoMetadata(videoMeta);
    return videoMeta;
  }

  private sendPostWithXHR(
    targetUrl: string,
    body: Blob,
    headers: Record<string, string>,
    onUploadProgress: (loadedBytes: number) => void
  ): Promise<{ status: number; response: string }> {
    return new Promise((resolve, reject) => {
      if (!targetUrl) return reject(new Error('Missing Backblaze B2 upload URL'));

      const xhr = new XMLHttpRequest();
      this.activeXHRs.add(xhr);

      xhr.open('POST', targetUrl, true);
      for (const [key, value] of Object.entries(headers)) {
        xhr.setRequestHeader(key, value);
      }

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) {
          onUploadProgress(e.loaded);
        }
      };

      xhr.onload = () => {
        this.activeXHRs.delete(xhr);
        resolve({ status: xhr.status, response: xhr.responseText });
      };

      xhr.onerror = () => {
        this.activeXHRs.delete(xhr);
        reject(new Error('Network connectivity issue while transmitting chunk. Retrying...'));
      };

      xhr.onabort = () => {
        this.activeXHRs.delete(xhr);
        reject(new Error('Chunk request aborted.'));
      };

      xhr.send(body);
    });
  }

  private updateMetrics(currentLoaded: number) {
    const { percent, speed, etaSeconds } = this.speedTracker.update(currentLoaded, this.file.size);
    this.notifyProgress('uploading', percent, currentLoaded, speed, etaSeconds);
  }

  private calculatePercent(): number {
    return Math.min(100, Math.round((this.currentByte / this.file.size) * 100));
  }

  private notifyProgress(
    status: UploadStatus,
    progress: number,
    uploadedBytes: number,
    speed: number,
    estimatedSecondsLeft: number,
    error?: string,
    uploadedFileId?: string
  ) {
    if (this.onProgress) {
      this.onProgress({
        status,
        progress,
        uploadedBytes,
        totalBytes: this.file.size,
        speed,
        estimatedSecondsLeft,
        error,
        uploadedFileId,
      });
    }
  }

  private abortAllActiveXHRs(): void {
    for (const xhr of this.activeXHRs) {
      xhr.abort();
    }
    this.activeXHRs.clear();
  }

  public pause(): void {
    this.isPaused = true;
    this.abortAllActiveXHRs();
    this.notifyProgress('paused', this.calculatePercent(), this.currentByte, 0, 0);
  }

  public resume(): void {
    if (!this.isPaused) return;
    this.isPaused = false;
    this.speedTracker.reset(this.currentByte);
    this.notifyProgress('uploading', this.calculatePercent(), this.currentByte, 0, 0);
  }

  public cancel(): void {
    this.isCancelled = true;
    this.isPaused = false;
    this.abortAllActiveXHRs();
    this.notifyProgress('cancelled', 0, 0, 0, 0);
  }
}
