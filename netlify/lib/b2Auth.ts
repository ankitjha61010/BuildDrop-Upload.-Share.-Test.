// Shared Backblaze B2 Native API client for both Node-based Netlify Functions and
// Deno-based Netlify Edge Functions - uses only Web-standard fetch, btoa, and crypto.subtle.

const B2_AUTHORIZE_URL = 'https://api.backblazeb2.com/b2api/v2/b2_authorize_account';

export interface B2AuthContext {
  authorizationToken: string;
  apiUrl: string;
  downloadUrl: string;
  accountId: string;
  allowed?: {
    bucketId?: string | null;
    bucketName?: string | null;
    capabilities?: string[];
  };
}

export interface B2BucketInfo {
  bucketId: string;
  bucketName: string;
  corsRules?: any[];
}

export interface B2FileVersion {
  fileId: string;
  fileName: string;
  action: 'start' | 'upload' | 'hide' | 'folder';
  contentLength: number;
  contentType: string;
  contentSha1?: string;
  fileInfo?: Record<string, string>;
  uploadTimestamp: number;
}

let cachedAuth: { ctx: B2AuthContext; expiresAt: number } | null = null;
let cachedBucket: { info: B2BucketInfo; expiresAt: number } | null = null;

function getEnv(name: string, required = true): string {
  const denoEnv = (globalThis as any).Deno?.env;
  const value: string | undefined = denoEnv
    ? denoEnv.get(name)
    : typeof process !== 'undefined'
    ? process.env[name]
    : undefined;
  if (!value && required) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return (value || '').trim();
}

export async function sha1Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', data as BufferSource);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function getB2Auth(forceRefresh = false): Promise<B2AuthContext> {
  if (!forceRefresh && cachedAuth && Date.now() < cachedAuth.expiresAt) {
    return cachedAuth.ctx;
  }

  const keyId = getEnv('B2_KEY_ID');
  const appKey = getEnv('B2_APPLICATION_KEY');

  const res = await fetch(B2_AUTHORIZE_URL, {
    method: 'GET',
    headers: {
      Authorization: `Basic ${btoa(`${keyId}:${appKey}`)}`,
    },
  });

  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`B2 authorize failed (${res.status}): ${detail}`);
  }

  const data = await res.json();
  const ctx: B2AuthContext = {
    authorizationToken: data.authorizationToken,
    apiUrl: data.apiUrl,
    downloadUrl: data.downloadUrl,
    accountId: data.accountId,
    allowed: data.allowed,
  };

  // B2 auth tokens are valid for 24 hours; cache for 12 hours
  cachedAuth = { ctx, expiresAt: Date.now() + 12 * 60 * 60 * 1000 };
  return ctx;
}

const BUILDDROP_CORS_RULE = {
  corsRuleName: 'allowBuildDropUploads',
  allowedOrigins: ['*'],
  allowedHeaders: [
    'authorization',
    'content-type',
    'x-bz-file-name',
    'x-bz-content-sha1',
    'x-bz-part-number',
    'x-bz-info-*',
  ],
  allowedOperations: [
    'b2_upload_file',
    'b2_upload_part',
    'b2_download_file_by_id',
    'b2_download_file_by_name',
  ],
  exposeHeaders: ['x-bz-content-sha1', 'x-bz-file-id', 'x-bz-file-name'],
  maxAgeSeconds: 3600,
};

async function ensureBucketCors(auth: B2AuthContext, bucket: any): Promise<void> {
  const existingRules: any[] = Array.isArray(bucket.corsRules) ? bucket.corsRules : [];
  const hasRule = existingRules.some((r) => r.corsRuleName === 'allowBuildDropUploads');
  if (hasRule) return;

  try {
    await fetch(`${auth.apiUrl}/b2api/v2/b2_update_bucket`, {
      method: 'POST',
      headers: {
        Authorization: auth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        accountId: auth.accountId,
        bucketId: bucket.bucketId,
        corsRules: [...existingRules, BUILDDROP_CORS_RULE],
      }),
    });
  } catch (err) {
    console.warn('[B2] Unable to update bucket CORS rules:', err);
  }
}

export async function resolveB2Bucket(auth: B2AuthContext): Promise<B2BucketInfo> {
  if (cachedBucket && Date.now() < cachedBucket.expiresAt) {
    return cachedBucket.info;
  }

  if (auth.allowed?.bucketId) {
    let resolvedName = auth.allowed.bucketName || getEnv('B2_BUCKET_NAME', false) || '';
    if (!resolvedName) {
      try {
        const listRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_buckets`, {
          method: 'POST',
          headers: {
            Authorization: auth.authorizationToken,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            accountId: auth.accountId,
            bucketId: auth.allowed.bucketId,
          }),
        });
        if (listRes.ok) {
          const listData = await listRes.json();
          const match = (listData.buckets || []).find((b: any) => b.bucketId === auth.allowed?.bucketId);
          if (match?.bucketName) {
            resolvedName = match.bucketName;
          }
        }
      } catch {
        // Ignore if key lacks listBuckets capability
      }
    }
    const info: B2BucketInfo = {
      bucketId: auth.allowed.bucketId,
      bucketName: resolvedName,
    };
    cachedBucket = { info, expiresAt: Date.now() + 12 * 60 * 60 * 1000 };
    return info;
  }

  const desiredName = getEnv('B2_BUCKET_NAME', false);
  const desiredId = getEnv('B2_BUCKET_ID', false);

  const listRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_list_buckets`, {
    method: 'POST',
    headers: {
      Authorization: auth.authorizationToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      accountId: auth.accountId,
      ...(desiredId ? { bucketId: desiredId } : {}),
    }),
  });

  if (!listRes.ok) {
    const detail = await listRes.text().catch(() => '');
    throw new Error(`B2 list buckets failed (${listRes.status}): ${detail}`);
  }

  const listData = await listRes.json();
  const buckets: any[] = listData.buckets || [];

  let target =
    (desiredId && buckets.find((b) => b.bucketId === desiredId)) ||
    (desiredName && buckets.find((b) => b.bucketName === desiredName)) ||
    buckets.find((b) => b.bucketName.startsWith('builddrop-')) ||
    buckets[0];

  if (!target) {
    const candidateNames = [
      desiredName || `builddrop-${auth.accountId.toLowerCase()}`,
      `builddrop-${auth.accountId.toLowerCase()}-${Date.now().toString().slice(-4)}`,
    ];

    for (const candidateName of candidateNames) {
      const createRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_create_bucket`, {
        method: 'POST',
        headers: {
          Authorization: auth.authorizationToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          accountId: auth.accountId,
          bucketName: candidateName,
          bucketType: 'allPrivate',
          corsRules: [BUILDDROP_CORS_RULE],
        }),
      });

      if (createRes.ok) {
        target = await createRes.json();
        break;
      }

      const errText = await createRes.text().catch(() => '');
      if (!errText.includes('duplicate_bucket_name')) {
        throw new Error(`B2 create bucket failed (${createRes.status}): ${errText}`);
      }
    }
  } else {
    await ensureBucketCors(auth, target);
  }

  if (!target) {
    throw new Error('Failed to resolve or create a Backblaze B2 bucket');
  }

  const info: B2BucketInfo = {
    bucketId: target.bucketId,
    bucketName: target.bucketName,
    corsRules: target.corsRules,
  };
  cachedBucket = { info, expiresAt: Date.now() + 12 * 60 * 60 * 1000 };
  return info;
}

export function getBuildFolderPrefix(fileName: string): string {
  const idx = fileName.lastIndexOf('/');
  return idx >= 0 ? fileName.slice(0, idx + 1) : '';
}

export function encodeB2FileNameHeader(fileName: string): string {
  return encodeURIComponent(fileName).replace(/%2F/g, '/');
}

export async function b2GetFileInfo(auth: B2AuthContext, fileId: string): Promise<B2FileVersion | null> {
  let activeAuth = auth;
  let res = await fetch(`${activeAuth.apiUrl}/b2api/v2/b2_get_file_info`, {
    method: 'POST',
    headers: {
      Authorization: activeAuth.authorizationToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fileId }),
  });

  if (res.status === 401) {
    activeAuth = await getB2Auth(true);
    res = await fetch(`${activeAuth.apiUrl}/b2api/v2/b2_get_file_info`, {
      method: 'POST',
      headers: {
        Authorization: activeAuth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ fileId }),
    });
  }

  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    if (res.status === 400 && /file_not_present|not_found|invalid/i.test(detail)) {
      return null;
    }
    throw new Error(`B2 get_file_info failed (${res.status}): ${detail}`);
  }
  return await res.json();
}

export async function b2ListFileVersions(
  auth: B2AuthContext,
  bucketId: string,
  prefix?: string,
  maxFileCount = 1000
): Promise<B2FileVersion[]> {
  const allFiles: B2FileVersion[] = [];
  let startFileName: string | undefined;
  let startFileId: string | undefined;
  let activeAuth = auth;

  do {
    const body: Record<string, any> = {
      bucketId,
      maxFileCount,
    };
    if (prefix) body.prefix = prefix;
    if (startFileName) body.startFileName = startFileName;
    if (startFileId) body.startFileId = startFileId;

    let res = await fetch(`${activeAuth.apiUrl}/b2api/v2/b2_list_file_versions`, {
      method: 'POST',
      headers: {
        Authorization: activeAuth.authorizationToken,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (res.status === 401) {
      activeAuth = await getB2Auth(true);
      res = await fetch(`${activeAuth.apiUrl}/b2api/v2/b2_list_file_versions`, {
        method: 'POST',
        headers: {
          Authorization: activeAuth.authorizationToken,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    }

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`B2 list_file_versions failed (${res.status}): ${detail}`);
    }

    const data = await res.json();
    const files: B2FileVersion[] = data.files || [];
    allFiles.push(...files);

    startFileName = data.nextFileName || undefined;
    startFileId = data.nextFileId || undefined;
  } while (startFileName && allFiles.length < 5000);

  return allFiles;
}

export async function b2DeleteFileVersion(
  auth: B2AuthContext,
  fileId: string,
  fileName: string
): Promise<boolean> {
  const res = await fetch(`${auth.apiUrl}/b2api/v2/b2_delete_file_version`, {
    method: 'POST',
    headers: {
      Authorization: auth.authorizationToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ fileId, fileName }),
  });

  if (res.status === 404) return true;
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    if (/file_not_present|not_found/i.test(detail)) return true;
    console.warn(`B2 delete_file_version failed (${res.status}): ${detail}`);
    return false;
  }
  return true;
}

export async function b2UploadSmallFile(
  auth: B2AuthContext,
  bucketId: string,
  fileName: string,
  contentType: string,
  bytes: Uint8Array,
  fileInfo: Record<string, string> = {}
): Promise<B2FileVersion> {
  const urlRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_upload_url`, {
    method: 'POST',
    headers: {
      Authorization: auth.authorizationToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ bucketId }),
  });

  if (!urlRes.ok) {
    const detail = await urlRes.text().catch(() => '');
    throw new Error(`B2 get_upload_url failed (${urlRes.status}): ${detail}`);
  }

  const { uploadUrl, authorizationToken } = await urlRes.json();
  const sha1 = await sha1Hex(bytes);

  const headers: Record<string, string> = {
    Authorization: authorizationToken,
    'X-Bz-File-Name': encodeB2FileNameHeader(fileName),
    'Content-Type': contentType || 'application/octet-stream',
    'X-Bz-Content-Sha1': sha1,
  };

  for (const [k, v] of Object.entries(fileInfo)) {
    if (v !== undefined && v !== null) {
      headers[`X-Bz-Info-${k}`] = encodeURIComponent(String(v));
    }
  }

  const uploadRes = await fetch(uploadUrl, {
    method: 'POST',
    headers,
    body: bytes as BodyInit,
  });

  if (!uploadRes.ok) {
    const detail = await uploadRes.text().catch(() => '');
    throw new Error(`B2 upload_file failed (${uploadRes.status}): ${detail}`);
  }

  return await uploadRes.json();
}

export async function readSidecarMetadata(
  auth: B2AuthContext,
  bucketId: string,
  buildPrefix: string
): Promise<Record<string, string> | null> {
  if (!buildPrefix) return null;
  const metaName = `${buildPrefix}metadata.json`;
  const versions = await b2ListFileVersions(auth, bucketId, metaName, 5);
  const latest = versions.find((v) => v.fileName === metaName && v.action === 'upload');
  if (!latest) return null;

  const res = await fetch(
    `${auth.downloadUrl}/b2api/v2/b2_download_file_by_id?fileId=${encodeURIComponent(latest.fileId)}`,
    {
      headers: { Authorization: auth.authorizationToken },
    }
  );
  if (!res.ok) return null;
  try {
    return await res.json();
  } catch {
    return null;
  }
}

export async function writeSidecarMetadata(
  auth: B2AuthContext,
  bucketId: string,
  buildPrefix: string,
  updates: Record<string, string | undefined>
): Promise<Record<string, string>> {
  const existing = (await readSidecarMetadata(auth, bucketId, buildPrefix)) || {};
  const merged: Record<string, string> = { ...existing };

  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined) {
      delete merged[k];
    } else {
      merged[k] = v;
    }
  }

  const metaName = `${buildPrefix}metadata.json`;
  const oldVersions = await b2ListFileVersions(auth, bucketId, metaName, 20);

  const bytes = new TextEncoder().encode(JSON.stringify(merged));
  await b2UploadSmallFile(auth, bucketId, metaName, 'application/json', bytes);

  // Clean up previous metadata.json versions
  for (const old of oldVersions) {
    if (old.fileName === metaName) {
      await b2DeleteFileVersion(auth, old.fileId, old.fileName);
    }
  }

  return merged;
}

export async function deleteBuildPrefix(
  auth: B2AuthContext,
  bucketId: string,
  buildPrefix: string
): Promise<number> {
  if (!buildPrefix) return 0;
  const files = await b2ListFileVersions(auth, bucketId, buildPrefix, 1000);
  let deleted = 0;
  for (const f of files) {
    if (f.fileName.startsWith(buildPrefix)) {
      const ok = await b2DeleteFileVersion(auth, f.fileId, f.fileName);
      if (ok) deleted++;
    }
  }
  return deleted;
}

export function decodeFileInfo(fileInfo?: Record<string, string>): Record<string, string> {
  if (!fileInfo) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fileInfo)) {
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

const SHORTLINK_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
const SHORTLINKS_PREFIX = '_shortlinks/';

export function isShortCode(value: string): boolean {
  return /^[a-z0-9]{6}$/i.test(value);
}

export function generateShortCode(length = 6): string {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let code = '';
  for (let i = 0; i < length; i++) {
    code += SHORTLINK_CHARS[bytes[i] % SHORTLINK_CHARS.length];
  }
  return code;
}

export async function resolveShortCode(
  auth: B2AuthContext,
  bucket: B2BucketInfo,
  shortCode: string
): Promise<{ fileId: string; createdAt?: number } | null> {
  if (!isShortCode(shortCode)) return null;
  const normalized = shortCode.toLowerCase();
  const fileName = `${SHORTLINKS_PREFIX}${normalized}.json`;

  const versions = await b2ListFileVersions(auth, bucket.bucketId, fileName, 5);
  const latest = versions.find((v) => v.fileName === fileName);
  if (!latest || latest.action !== 'upload') return null;

  const infoProps = decodeFileInfo(latest.fileInfo);
  if (infoProps.file_id) {
    return { fileId: infoProps.file_id, createdAt: latest.uploadTimestamp };
  }

  let activeAuth = auth;
  let res = await fetch(
    `${activeAuth.apiUrl ? activeAuth.downloadUrl : auth.downloadUrl}/b2api/v2/b2_download_file_by_id?fileId=${encodeURIComponent(latest.fileId)}`,
    {
      headers: { Authorization: activeAuth.authorizationToken },
    }
  );

  if (res.status === 401) {
    activeAuth = await getB2Auth(true);
    res = await fetch(
      `${activeAuth.downloadUrl}/b2api/v2/b2_download_file_by_id?fileId=${encodeURIComponent(latest.fileId)}`,
      {
        headers: { Authorization: activeAuth.authorizationToken },
      }
    );
  }

  if (res.status === 404) return null;
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`B2 download shortlink failed (${res.status}): ${detail}`);
  }
  try {
    const data = await res.json();
    if (data && typeof data.fileId === 'string' && data.fileId) {
      return data;
    }
    return null;
  } catch {
    return null;
  }
}

export async function createShortLink(
  auth: B2AuthContext,
  bucket: B2BucketInfo,
  fileId: string,
  buildPrefix?: string
): Promise<string> {
  // Check if build already has a short code in sidecar metadata
  if (buildPrefix) {
    try {
      const existingSidecar = await readSidecarMetadata(auth, bucket.bucketId, buildPrefix);
      if (existingSidecar?.builddrop_short_code && isShortCode(existingSidecar.builddrop_short_code)) {
        return existingSidecar.builddrop_short_code.toLowerCase();
      }
    } catch {
      // Proceed to generate a new short code
    }
  }

  let shortCode = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = generateShortCode(6);
    try {
      const existing = await resolveShortCode(auth, bucket, candidate);
      if (!existing) {
        shortCode = candidate;
        break;
      }
    } catch {
      shortCode = candidate;
      break;
    }
  }

  if (!shortCode) {
    shortCode = generateShortCode(6);
  }

  const payload = new TextEncoder().encode(
    JSON.stringify({ fileId, createdAt: Date.now() })
  );
  await b2UploadSmallFile(
    auth,
    bucket.bucketId,
    `${SHORTLINKS_PREFIX}${shortCode}.json`,
    'application/json',
    payload,
    { file_id: fileId }
  );

  if (buildPrefix) {
    await writeSidecarMetadata(auth, bucket.bucketId, buildPrefix, {
      builddrop_short_code: shortCode,
    }).catch((err) => {
      console.warn('[B2] Failed to save short code in sidecar:', err);
    });
  }

  return shortCode;
}

export async function getSignedB2DownloadUrl(
  auth: B2AuthContext,
  bucket: B2BucketInfo,
  fileName: string,
  contentDisposition?: string,
  validDurationInSeconds = 3600
): Promise<string | null> {
  if (!bucket.bucketName) return null;

  const body: Record<string, any> = {
    bucketId: bucket.bucketId,
    fileNamePrefix: fileName,
    validDurationInSeconds,
  };
  if (contentDisposition) {
    body.b2ContentDisposition = contentDisposition;
  }

  const authRes = await fetch(`${auth.apiUrl}/b2api/v2/b2_get_download_authorization`, {
    method: 'POST',
    headers: {
      Authorization: auth.authorizationToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!authRes.ok) return null;
  const authData = await authRes.json();
  if (!authData?.authorizationToken) return null;

  const params = new URLSearchParams({
    Authorization: authData.authorizationToken,
  });
  if (contentDisposition) {
    params.set('b2ContentDisposition', contentDisposition);
  }

  return `${auth.downloadUrl}/file/${encodeURIComponent(bucket.bucketName)}/${encodeB2FileNameHeader(fileName)}?${params.toString()}`;
}

export async function deleteShortLink(
  auth: B2AuthContext,
  bucketId: string,
  shortCode?: string
): Promise<void> {
  if (!shortCode || !isShortCode(shortCode)) return;
  const fileName = `${SHORTLINKS_PREFIX}${shortCode.toLowerCase()}.json`;
  const versions = await b2ListFileVersions(auth, bucketId, fileName, 10);
  for (const v of versions) {
    if (v.fileName === fileName) {
      await b2DeleteFileVersion(auth, v.fileId, v.fileName);
    }
  }
}
