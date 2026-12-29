import React, { useState, useEffect, useRef } from 'react';
import { useToast } from '../../context/ToastContext';
import { ResumableUploader, MAX_FILE_SIZE_BYTES } from '../../services/resumableUpload';
import { UploadProgress } from './UploadProgress';
import { UploadProgressInfo, VideoMetadata } from '../../types';
import { qrService } from '../../services/qrService';
import { CopyLinkButton } from '../common/CopyLinkButton';
import { QRModal } from '../common/QRModal';
import { FileCategory, formatFileSize, getFileTypeMeta, isIpaFile, isAndroidPackageFile, parseAppMetadataFromFilename } from '../../utils/fileType';
import { storageApi, normalizeAppIconUrl } from '../../services/storageApi';
import { getOrCreateUserId } from '../../utils/userId';
import {
  UploadCloud,
  CheckCircle2,
  QrCode,
  ShieldAlert,
  Smartphone,
  Folder,
  Copy,
  Trash2,
  ExternalLink,
  History,
  Clock,
} from 'lucide-react';

const MAX_PREVIEW_BYTES = 100 * 1024 * 1024; // 100 MB — skip <video>/<img> blob previews above this to prevent mobile OOM crashes
const MAX_CLIENT_PARSE_BYTES = 250 * 1024 * 1024; // 250 MB — skip client-side IPA/APK zip parsing above this

interface FileUploaderProps {
  targetFolder?: string;
  showTargetFolderDropdown?: boolean;
  onUploadComplete?: (file: VideoMetadata) => void;
}

export const FileUploader: React.FC<FileUploaderProps> = ({ targetFolder, showTargetFolderDropdown, onUploadComplete }) => {
  const { showToast } = useToast();

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [description, setDescription] = useState<string>('');
  const [videoPreviewUrl, setVideoPreviewUrl] = useState<string | null>(null);
  const [parsedFileMeta, setParsedFileMeta] = useState<{ appName?: string; bundleId?: string; bundleVersion?: string; buildNumber?: string; appIcon?: string } | null>(null);
  const [fileCategory, setFileCategory] = useState<FileCategory>('other');
  const [dragActive, setDragActive] = useState(false);
  const [progressInfo, setProgressInfo] = useState<UploadProgressInfo | null>(null);
  const [uploadedVideo, setUploadedVideo] = useState<VideoMetadata | null>(null);
  const [uploaderInstance, setUploaderInstance] = useState<ResumableUploader | null>(null);
  const [isQRModalOpen, setIsQRModalOpen] = useState(false);
  const [activeTargetFolder, setActiveTargetFolder] = useState<string>(targetFolder || 'BuildDrop_Uploads');
  const [expirationDays, setExpirationDays] = useState<number>(30);
  const [recentUploads, setRecentUploads] = useState<VideoMetadata[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadRecentUploads = async () => {
    const currentUserId = getOrCreateUserId();
    const cache = storageApi.getLocalMetadataCache();
    const list = Object.values(cache)
      .filter((item): item is VideoMetadata => Boolean(item && item.id && item.name && (!item.userId || item.userId === currentUserId)))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .slice(0, 3)
      // Self-heals cache entries saved before icon URLs were routed through /api/download-file -
      // without this, a build cached with the old raw Drive hotlink would show a broken icon
      // forever, since nothing else ever re-derives this field for an already-cached item.
      .map((item) => {
        const normalizedIcon = normalizeAppIconUrl(item.appIcon);
        if (normalizedIcon !== item.appIcon) {
          const healed = { ...item, appIcon: normalizedIcon };
          storageApi.cacheVideoMetadata(healed as VideoMetadata);
          return healed;
        }
        return item;
      });
    setRecentUploads(list);

    // Verify recent builds against storage metadata and purge any non-existent/deleted files from cache
    for (const item of list) {
      try {
        const res = await fetch(`/api/get-metadata?id=${encodeURIComponent(item.id)}`);
        if (res.status === 404) {
          storageApi.removeCachedMetadata(item.id);
          setRecentUploads((prev) => prev.filter((i) => i.id !== item.id));
        } else if (res.ok) {
          const fresh = await res.json();
          if (fresh?.shortCode && fresh.shortCode !== item.shortCode) {
            const updated = { ...item, shortCode: fresh.shortCode };
            storageApi.cacheVideoMetadata(updated);
            setRecentUploads((prev) => prev.map((i) => (i.id === item.id ? updated : i)));
          }
        }
      } catch { }
    }
  };

  useEffect(() => {
    loadRecentUploads();
  }, []);

  const handleDeleteRecent = async (fileId: string, fileName: string) => {
    if (!window.confirm(`Are you sure you want to permanently delete "${fileName}"? This will delete the build folder and all its contents.`)) {
      return;
    }
    try {
      await storageApi.consumeTemporaryDownload(fileId);
      storageApi.removeCachedMetadata(fileId);
      showToast('File Deleted', `"${fileName}" has been deleted from cloud storage and cache.`, 'info');
      loadRecentUploads();
    } catch (err: any) {
      storageApi.removeCachedMetadata(fileId);
      showToast('File Removed', `"${fileName}" removed from list.`, 'info');
      loadRecentUploads();
    }
  };

  const handleClearAllHistory = () => {
    const cache = storageApi.getLocalMetadataCache();
    Object.keys(cache).forEach((id) => storageApi.removeCachedMetadata(id));
    setRecentUploads([]);
    showToast('Cache Cleared', 'All local recent uploads history cleared.', 'info');
  };

  const handleCopyRecentLink = (fileId: string, shortCode?: string) => {
    const shareUrl = qrService.getFileUrl(fileId, shortCode);
    navigator.clipboard.writeText(shareUrl);
    showToast('Link Copied', 'Share link copied to clipboard!', 'success');
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'dragenter' || e.type === 'dragover') {
      setDragActive(true);
    } else if (e.type === 'dragleave') {
      setDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handleFileSelection(e.dataTransfer.files[0]);
    }
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      handleFileSelection(file);
    }
  };

  const handleFileSelection = (file: File) => {
    setUploadedVideo(null);
    setProgressInfo(null);
    setParsedFileMeta(null);
    setDescription('');
    if (videoPreviewUrl) {
      URL.revokeObjectURL(videoPreviewUrl);
      setVideoPreviewUrl(null);
    }

    if (file.size > MAX_FILE_SIZE_BYTES) {
      showToast(
        'File Too Large',
        `Maximum file size is 12 GB. Selected file is ${(file.size / (1024 * 1024 * 1024)).toFixed(2)} GB.`,
        'error',
        6000
      );
      setSelectedFile(null);
      return;
    }

    setSelectedFile(file);

    const category = getFileTypeMeta(file.name, file.type).category;
    setFileCategory(category);

    if ((category === 'video' || category === 'image') && file.size <= MAX_PREVIEW_BYTES) {
      try {
        const url = URL.createObjectURL(file);
        setVideoPreviewUrl(url);
      } catch {
        setVideoPreviewUrl(null);
      }
    } else {
      setVideoPreviewUrl(null);
    }

    // Immediately extract app info for IPA / APK files using browser bundle (skip huge files to avoid mobile OOM)
    if (/\.(ipa|apk)$/i.test(file.name) && file.size <= MAX_CLIENT_PARSE_BYTES) {
      import('app-info-parser/dist/app-info-parser.js').then(async (module) => {
        try {
          const AppInfoParserModule = module.default || (module as any).AppInfoParser || (window as any).AppInfoParser;
          if (!AppInfoParserModule) return;

          const parser = new AppInfoParserModule(file);
          const info: any = await parser.parse();

          let rawAppName = info.CFBundleDisplayName || info.CFBundleName || info.application?.label;
          if (Array.isArray(rawAppName)) rawAppName = rawAppName[0];
          if (typeof rawAppName === 'object' && rawAppName) rawAppName = rawAppName.value || rawAppName[0];

          const bundleId = info.CFBundleIdentifier || info.package;
          const bundleVersion = info.CFBundleShortVersionString || info.versionName || info.CFBundleVersion;
          const buildNumber = info.CFBundleVersion || (info.versionCode ? info.versionCode.toString() : undefined);

          let appIconData: string | undefined = undefined;

          // Density-ordered regex matching for crisp HD launcher icons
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
              } catch { }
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
                  } catch { }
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

          setParsedFileMeta({
            appName: typeof rawAppName === 'string' ? rawAppName : undefined,
            bundleId,
            bundleVersion,
            buildNumber,
            appIcon: appIconData,
          });
        } catch (err) {
          console.warn('Pre-upload app info extraction error:', err);
        }
      });
    }
  };

  const startUpload = async () => {
    if (!selectedFile) return;

    const uploader = new ResumableUploader({
      file: selectedFile,
      targetFolder: activeTargetFolder,
      description: description.trim() || undefined,
      expirationDays,
      extractedMeta: parsedFileMeta || undefined,
      onProgress: (info) => {
        setProgressInfo(info);
      },
    });

    setUploaderInstance(uploader);

    try {
      const result = await uploader.start();
      setUploadedVideo(result);
      loadRecentUploads();
      onUploadComplete?.(result);
      showToast('Upload Successful!', `"${selectedFile.name}" is ready to share.`, 'success', 5000);
    } catch (err: any) {
      if (err.message !== 'Upload was cancelled.') {
        const isStorageFull = /storage|quota|full|space|exceeded|507/i.test(err.message || '');
        const title = isStorageFull ? 'Cloud Storage Full' : 'Upload Error';
        const msg = isStorageFull
          ? 'Cloud storage space is currently full. Please wait a few moments while expired builds auto-cleanup, or try again later.'
          : (err.message || 'Failed to upload to Backblaze B2.');
        showToast(title, msg, 'error', 8000);
      }
    }
  };

  const handleCancelSelection = () => {
    if (uploaderInstance) {
      uploaderInstance.cancel();
    }
    if (videoPreviewUrl) {
      URL.revokeObjectURL(videoPreviewUrl);
    }
    setSelectedFile(null);
    setVideoPreviewUrl(null);
    setFileCategory('other');
    setProgressInfo(null);
    setUploaderInstance(null);
    setUploadedVideo(null);
    setDescription('');
    setExpirationDays(30);
    loadRecentUploads();
  };

  const shareUrl = uploadedVideo ? qrService.getFileUrl(uploadedVideo.id, uploadedVideo.shortCode) : '';

  return (
    <div className={`${selectedFile && !uploadedVideo ? 'max-w-5xl' : 'max-w-3xl'} mx-auto space-y-6 transition-all duration-300`}>
      {/* Target Folder Selector Dropdown (Admin Only when requested) */}
      {Boolean(showTargetFolderDropdown) && (
        <div className="glass-panel p-3 px-4 rounded-2xl border border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-900/60">
          <div className="flex items-center gap-2 text-xs font-semibold text-slate-300">
            <Folder className="w-4 h-4 text-indigo-400 shrink-0" />
            <span>Upload Target Folder (Admin):</span>
          </div>
          <select
            value={activeTargetFolder}
            onChange={(e) => setActiveTargetFolder(e.target.value)}
            className="bg-slate-800 text-xs font-bold text-indigo-200 px-3 py-1.5 rounded-xl border border-indigo-500/30 focus:outline-none focus:border-indigo-400 cursor-pointer shadow-sm"
          >
            <option value="BuildDrop_Uploads">BuildDrop_Uploads (Public User Storage)</option>
            <option value="Private_BuildDrop_Uploads">Private_BuildDrop_Uploads (Private Storage)</option>
          </select>
        </div>
      )}

      {/* Upload Success State Screen */}
      {uploadedVideo ? (
        <div className="glass-card p-8 rounded-3xl border border-emerald-500/30 text-center relative overflow-hidden animate-fadeIn shadow-2xl">
          <div className="absolute top-0 right-0 -mt-12 -mr-12 w-48 h-48 bg-emerald-500/10 rounded-full blur-3xl pointer-events-none"></div>

          <div className="w-20 h-20 rounded-3xl bg-emerald-500/15 border border-emerald-500/30 flex items-center justify-center mx-auto mb-6 text-emerald-400">
            <CheckCircle2 className="w-10 h-10" />
          </div>

          <span className="inline-block px-3 py-1 rounded-full text-xs font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 mb-2">
            UPLOAD SUCCESSFUL
          </span>

          <h2 className="text-2xl sm:text-3xl font-extrabold text-white mb-2">
            File Uploaded Successfully
          </h2>
          <p className="text-sm text-slate-300 max-w-lg mx-auto mb-6">
            Your encrypted transfer link is ready to share. Anyone with this link can view or download the file.
          </p>

          {uploadedVideo.description && (
            <div className="p-4 rounded-2xl bg-slate-900/90 border border-slate-800 max-w-xl mx-auto mb-6 text-left">
              <span className="text-xs text-slate-400 font-medium block mb-1">Description:</span>
              <p className="text-sm text-slate-200 whitespace-pre-wrap break-words [overflow-wrap:anywhere] max-h-64 overflow-y-auto">
                {uploadedVideo.description}
              </p>
            </div>
          )}

          {/* Share URL Box */}
          <div className="p-4 rounded-2xl bg-slate-900/90 border border-slate-800 max-w-xl mx-auto mb-8 text-left">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-xs text-slate-400 font-medium">Share Link:</span>
            </div>
            <p className="text-xs sm:text-sm font-mono text-indigo-300 bg-black/40 p-3 rounded-xl border border-slate-800 break-all select-all">
              {shareUrl}
            </p>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center justify-center gap-3">
            <CopyLinkButton url={shareUrl} label="Copy Share Link" className="px-6 py-3" />

            <button
              onClick={() => setIsQRModalOpen(true)}
              className="inline-flex items-center gap-2 px-5 py-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 font-semibold border border-slate-700 hover:border-slate-600 transition-all text-sm"
            >
              <QrCode className="w-4 h-4 text-indigo-400" />
              Generate QR
            </button>

            <button
              onClick={handleCancelSelection}
              className="inline-flex items-center gap-2 px-6 py-3 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold shadow-lg shadow-indigo-600/30 transition-all text-sm"
            >
              Upload Another File
            </button>
          </div>

          {isQRModalOpen && (
            <QRModal
              isOpen={isQRModalOpen}
              onClose={() => setIsQRModalOpen(false)}
              videoId={uploadedVideo.id}
              videoTitle={uploadedVideo.name}
            />
          )}
        </div>
      ) : (
        <>
          {/* Main Upload / Dropzone Area */}
          {!selectedFile ? (
            <div
              onDragEnter={handleDrag}
              onDragLeave={handleDrag}
              onDragOver={handleDrag}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              className={`glass-panel p-6 sm:p-8 rounded-3xl border-2 border-dashed text-center cursor-pointer transition-all duration-300 relative overflow-hidden group ${dragActive
                ? 'border-indigo-500 bg-indigo-500/10 scale-[1.01]'
                : 'border-slate-700 hover:border-indigo-500/60 hover:bg-slate-800/40'
                }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                onChange={handleFileChange}
                className="hidden"
              />

              <div className="w-14 h-14 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 flex items-center justify-center mx-auto mb-3 text-indigo-400 group-hover:scale-110 group-hover:bg-indigo-500/20 transition-all duration-300">
                <UploadCloud className="w-7 h-7" />
              </div>

              <h3 className="text-lg sm:text-xl font-bold text-white mb-1.5">
                Drag and drop any file here
              </h3>
              <p className="text-xs sm:text-sm text-slate-400 mb-4 max-w-md mx-auto">
                Or click to browse from desktop or select files (APK, ZIP, videos, etc.) on mobile devices.
              </p>

              {/* Supported formats & limits */}
              <div className="inline-flex flex-wrap items-center justify-center gap-2 max-w-md mx-auto">
                <span className="px-3 py-1 rounded-full text-xs font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                  Max Size: 12 GB
                </span>
                <span className="px-3 py-1 rounded-full text-xs font-medium bg-slate-800/90 text-slate-300 border border-slate-700">
                  APK, ZIP, MP4, MKV, Any Format
                </span>
                {Boolean(showTargetFolderDropdown) && (
                  <span className="px-3 py-1 rounded-full text-xs font-medium bg-slate-800/90 text-indigo-300 border border-indigo-500/30">
                    Target: {activeTargetFolder}
                  </span>
                )}
              </div>
            </div>
          ) : (
            /* Selected File Details & Preview - Balanced Left/Right Split Layout */
            <div className="glass-card p-4 sm:p-6 rounded-3xl border border-slate-800 shadow-2xl">
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
                {/* Left Column: File Preview, Info & Description */}
                <div className="lg:col-span-6 p-4 sm:p-5 rounded-2xl bg-slate-900/55 border border-slate-800/80 flex flex-col justify-between gap-4">
                  <div className="space-y-4">
                {/* Real Preview (video/image), App Icon, or File-Type Icon */}
                {(() => {
                  const isIpa = isIpaFile(selectedFile.name);
                  const isAndroidPkg = isAndroidPackageFile(selectedFile.name);
                  const isAppPkg = isIpa || isAndroidPkg || fileCategory === 'apk';
                  const appMeta = parseAppMetadataFromFilename(selectedFile.name);

                  const displayName = parsedFileMeta?.appName || appMeta.cleanAppName || selectedFile.name;
                  const displayBundleId = parsedFileMeta?.bundleId || `com.builddrop.${(displayName || 'app').toLowerCase().replace(/[^a-z0-9]/g, '')}`;
                  const displayVersion = parsedFileMeta?.bundleVersion || appMeta.version;
                  const displayBuild = parsedFileMeta?.buildNumber || appMeta.buildNumber;

                  const platformLabel = isIpa ? 'iOS Build (.ipa)' : isAndroidPkg ? 'Android Package (.apk)' : 'App Package';
                  const appInitials = (displayName || 'App').split(' ').filter(Boolean).map(w => w[0] || '').join('').slice(0, 4) || 'APP';

                  return (
                    <>
                      <div className="flex flex-row gap-3.5 items-center">
                        <div className="w-20 h-20 sm:w-24 sm:h-24 bg-[#0a0e17] rounded-2xl overflow-hidden border border-slate-800 relative flex items-center justify-center shrink-0">
                        {videoPreviewUrl && fileCategory === 'video' ? (
                          <video
                            src={videoPreviewUrl}
                            className="w-full h-full object-contain"
                            controls
                            playsInline
                            preload="metadata"
                          />
                        ) : videoPreviewUrl && fileCategory === 'image' ? (
                          <img
                            src={videoPreviewUrl}
                            alt={selectedFile.name}
                            className="w-full h-full object-contain"
                          />
                        ) : parsedFileMeta?.appIcon ? (
                          <div className="w-full h-full bg-gradient-to-br from-slate-900 via-indigo-950/40 to-slate-950 p-2 sm:p-3 flex flex-col items-center justify-center text-center">
                            <img
                              src={parsedFileMeta.appIcon}
                              alt={displayName}
                              className="w-14 h-14 object-contain rounded-xl border border-white/10 shadow-xl bg-black/40 p-0.5"
                            />
                            <span className="hidden sm:block text-[9px] font-medium text-indigo-300 mt-1 leading-tight truncate max-w-full">
                              {platformLabel}
                            </span>
                          </div>
                        ) : isAppPkg ? (
                          <div className="w-full h-full bg-gradient-to-br from-indigo-950/80 via-purple-950/60 to-slate-950 p-4 flex flex-col items-center justify-center text-center select-none">
                            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-indigo-500 to-purple-600 border border-white/20 shadow-xl flex items-center justify-center mb-2">
                              <Smartphone className="w-6 h-6 text-white" />
                            </div>
                            <span className="text-xs font-extrabold tracking-widest uppercase text-white/90 truncate max-w-[170px] px-1">
                              {appInitials}
                            </span>
                            <span className="text-[10px] font-medium text-indigo-300 mt-0.5">
                              {platformLabel}
                            </span>
                          </div>
                        ) : (
                          <div className="flex flex-col items-center justify-center text-slate-500 p-4 text-center">
                            {(() => {
                              const meta = getFileTypeMeta(selectedFile.name, selectedFile.type);
                              return (
                                <>
                                  <div className={`w-14 h-14 rounded-2xl ${meta.bg} border ${meta.border} flex items-center justify-center mb-2`}>
                                    <meta.Icon className={`w-7 h-7 ${meta.iconColor}`} />
                                  </div>
                                  <span className="text-[11px] text-slate-300">{meta.label}</span>
                                </>
                              );
                            })()}
                          </div>
                        )}
                      </div>

                        <div className="flex-1 min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5 mb-1.5">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                              Ready (Max 12 GB)
                            </span>
                            {isAppPkg && (
                              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30">
                                {platformLabel}
                              </span>
                            )}
                          </div>
                          <h3 className="text-lg sm:text-xl font-bold text-white truncate" title={displayName}>
                            {displayName}
                          </h3>
                          <p className="font-mono text-[11px] text-slate-400 truncate mt-0.5" title={selectedFile.name}>
                            {selectedFile.name}
                          </p>
                        </div>
                      </div>

                      {/* Spec Pill Grid */}
                      <div className="grid grid-cols-2 gap-2.5 text-xs">
                        <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 min-w-0">
                          <span className="text-slate-400 block text-[10px] uppercase tracking-wider">File Size</span>
                          <span className="font-bold text-slate-100 mt-0.5 block">{formatFileSize(selectedFile.size)}</span>
                        </div>

                        {isAppPkg ? (
                          <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 min-w-0">
                            <span className="text-slate-400 block text-[10px] uppercase tracking-wider">Version & Build</span>
                            <span className="font-bold text-indigo-300 mt-0.5 block">v{displayVersion} (#{displayBuild})</span>
                          </div>
                        ) : (
                          <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 min-w-0">
                            <span className="text-slate-400 block text-[10px] uppercase tracking-wider">Category</span>
                            <span className="font-bold text-slate-100 truncate block mt-0.5">
                              {getFileTypeMeta(selectedFile.name, selectedFile.type).label}
                            </span>
                          </div>
                        )}

                        {isAppPkg && (
                          <div className="p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 min-w-0 col-span-2 sm:col-span-1">
                            <span className="text-slate-400 block text-[10px] uppercase tracking-wider">
                              {parsedFileMeta?.bundleId ? 'Bundle ID' : 'Est. Bundle ID'}
                            </span>
                            <span className="font-mono font-semibold text-slate-200 break-all block text-[11px] mt-0.5" title={displayBundleId}>
                              {displayBundleId}
                            </span>
                          </div>
                        )}

                        <div className={`p-2.5 rounded-xl bg-slate-950/60 border border-slate-800/80 min-w-0 ${isAppPkg ? 'col-span-2 sm:col-span-1' : 'col-span-2 sm:col-span-1'}`}>
                          <span className="text-slate-400 block text-[10px] uppercase tracking-wider">Storage</span>
                          <span className="font-semibold text-indigo-300 break-all block text-[11px] mt-0.5">{activeTargetFolder}</span>
                        </div>
                      </div>
                    </>
                  );
                })()}
                  </div>

                  {/* Build Description Input */}
                  <div>
                    <label htmlFor="build-description" className="block text-xs font-semibold text-slate-300 mb-1.5">
                      Description <span className="text-slate-500 font-normal">(optional, up to 30000 chars)</span>
                    </label>
                    <textarea
                      id="build-description"
                      value={description}
                      onChange={(e) => setDescription(e.target.value.slice(0, 30000))}
                      disabled={Boolean(progressInfo && progressInfo.status !== 'failed' && progressInfo.status !== 'cancelled')}
                      placeholder="Add release notes, build changes, or testing instructions..."
                      rows={3}
                      maxLength={30000}
                      className="w-full px-3.5 py-2 bg-[#090c13] border border-slate-800 rounded-xl text-xs text-white placeholder-slate-500 focus:outline-none focus:border-indigo-500 transition-all resize-y break-words [overflow-wrap:anywhere] disabled:opacity-50"
                    />
                    <p className="text-right text-[10px] text-slate-500 mt-1">{description.length}/30000</p>
                  </div>
                </div>

                {/* Right Column: Upload Progress & Controls (Full Height Balanced) */}
                <div className="lg:col-span-6 flex flex-col justify-between gap-4">
                  {progressInfo ? (
                    <UploadProgress
                      progressInfo={progressInfo}
                      fileName={selectedFile.name}
                      onPause={() => uploaderInstance?.pause()}
                      onResume={() => uploaderInstance?.resume()}
                      onCancel={handleCancelSelection}
                    />
                  ) : (
                    <div className="h-full p-5 sm:p-6 rounded-2xl bg-slate-900/75 border border-indigo-500/20 flex flex-col justify-between gap-5 relative overflow-hidden">
                      <div className="absolute -top-10 -right-10 w-40 h-40 bg-indigo-500/10 rounded-full blur-3xl pointer-events-none" />

                      <div className="space-y-4 relative z-10">
                        <div className="flex items-center justify-between">
                          <span className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-indigo-300">
                            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                            Ready to Transfer
                          </span>
                          <span className="text-[11px] font-mono text-slate-400">6x Parallel</span>
                        </div>

                        <p className="text-xs text-slate-400 leading-relaxed">
                          Uploads directly to Backblaze B2 cloud storage using 6 parallel streams with automatic{' '}
                          {expirationDays === 30 ? '1-month' : `${expirationDays}-day`} expiration.
                        </p>

                        {/* Idle Cloud Sync Visual (activates when Start Upload is clicked) */}
                        <div className="px-4 py-3.5 rounded-2xl bg-[#090d1a] border border-slate-800/90 flex items-center gap-4 opacity-75">
                          <div className="relative w-14 h-14 shrink-0 flex items-center justify-center">
                            <svg className="w-14 h-14 -rotate-90" viewBox="0 0 64 64">
                              <circle
                                cx="32"
                                cy="32"
                                r="26"
                                fill="none"
                                stroke="rgba(51, 65, 85, 0.5)"
                                strokeWidth="4.5"
                              />
                            </svg>
                            <div className="absolute inset-2 rounded-full bg-slate-800/60 text-slate-400 flex items-center justify-center">
                              <UploadCloud className="w-5 h-5" />
                            </div>
                          </div>

                          <div className="flex-1 min-w-0 space-y-2">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-slate-300 truncate">
                                Ready to Sync
                              </span>
                              <span className="text-[11px] font-mono font-bold text-slate-400 shrink-0">
                                0%
                              </span>
                            </div>
                            <div className="flex items-end gap-1 h-4">
                              {[0.4, 0.75, 0.55, 0.95, 0.65, 0.85, 0.5, 0.9, 0.6, 0.8, 0.45, 0.7].map((_, idx) => (
                                <span
                                  key={idx}
                                  className="flex-1 rounded-full bg-slate-700/60"
                                  style={{ height: '30%' }}
                                />
                              ))}
                            </div>
                            <p className="text-[10px] text-slate-500 truncate">
                              Click Start Upload to begin 6x parallel transfer
                            </p>
                          </div>
                        </div>

                        <div className="grid grid-cols-3 gap-2 text-center text-[11px]">
                          <div className="p-2 rounded-xl bg-slate-950/60 border border-slate-800/80 flex flex-col justify-center">
                            <span className="block font-bold text-slate-200">6x</span>
                            <span className="text-[10px] text-slate-400">Streams</span>
                          </div>
                          <div className="p-2 rounded-xl bg-slate-950/60 border border-slate-800/80 flex flex-col justify-center">
                            <span className="block font-bold text-slate-200">Direct</span>
                            <span className="text-[10px] text-slate-400">B2 Cloud</span>
                          </div>
                          <div className="p-2 rounded-xl bg-slate-950/60 border border-indigo-500/30 flex flex-col justify-center">
                            <select
                              aria-label="Auto Expiry"
                              value={expirationDays}
                              onChange={(e) => setExpirationDays(Number(e.target.value))}
                              className="w-full bg-transparent text-center font-bold text-indigo-300 text-[11px] focus:outline-none cursor-pointer"
                            >
                              <option value={3} className="bg-slate-900 text-slate-100">3 Days</option>
                              <option value={12} className="bg-slate-900 text-slate-100">12 Days</option>
                              <option value={30} className="bg-slate-900 text-slate-100">1 Month</option>
                            </select>
                            <span className="text-[10px] text-slate-400">Auto Expiry</span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-3 pt-3 border-t border-slate-800 relative z-10">
                        <button
                          onClick={handleCancelSelection}
                          className="px-4 py-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium text-xs sm:text-sm transition-colors"
                        >
                          Cancel
                        </button>
                        <button
                          onClick={startUpload}
                          className="flex-1 inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white font-semibold shadow-lg shadow-indigo-600/30 transition-all text-xs sm:text-sm"
                        >
                          <UploadCloud className="w-4 h-4" />
                          <span>Start Upload</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {progressInfo && (progressInfo.status === 'failed' || progressInfo.status === 'cancelled') && (
                    <div className="flex flex-wrap items-center justify-end gap-3">
                      <button
                        onClick={handleCancelSelection}
                        className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium text-xs sm:text-sm transition-colors"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={startUpload}
                        className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-semibold shadow-lg shadow-indigo-600/30 hover:shadow-indigo-500/50 transition-all text-xs sm:text-sm"
                      >
                        <UploadCloud className="w-4 h-4" />
                        <span>Retry Upload</span>
                      </button>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* User's 3 Previous Builds Section */}
      {recentUploads.length > 0 && (
        <div className="glass-card p-6 rounded-3xl border border-slate-800 space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <History className="w-5 h-5 text-indigo-400" />
              <h3 className="text-base font-bold text-white">Your Recent Uploads (Last 3 Builds)</h3>
            </div>
            <div className="flex items-center gap-3">
              <button
                onClick={handleClearAllHistory}
                className="text-xs font-semibold text-rose-400 hover:text-rose-300 transition-colors"
                title="Clear local upload cache"
              >
                Clear History
              </button>
              <span className="text-xs text-slate-400 font-mono">{recentUploads.length} item(s)</span>
            </div>
          </div>

          <div className="space-y-3">
            {recentUploads.map((item) => {
              const displayTitle = item.appName || item.originalFileName || item.name;
              const displayVersionStr = item.bundleVersion ? `v${item.bundleVersion} (#${item.buildNumber || '1'})` : formatFileSize(item.size);

              return (
                <div
                  key={item.id}
                  className="p-4 rounded-2xl bg-slate-900/80 border border-slate-800 hover:border-slate-700 transition-all flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
                >
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div className="w-12 h-12 rounded-2xl bg-slate-950 border border-slate-800 flex items-center justify-center shrink-0 overflow-hidden p-1 relative">
                      <Smartphone className="w-6 h-6 text-indigo-400" />
                      {item.appIcon && (
                        <img
                          src={item.appIcon}
                          alt={displayTitle}
                          className="w-full h-full object-contain rounded-xl absolute inset-0 p-1 bg-slate-950"
                          onError={(e) => {
                            e.currentTarget.style.display = 'none';
                          }}
                        />
                      )}
                    </div>

                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2 min-w-0">
                        <h4 className="text-sm font-bold text-white truncate max-w-xs" title={displayTitle}>
                          {displayTitle}
                        </h4>
                        {item.bundleId && (
                          <span className="text-[10px] font-mono text-indigo-300/90 bg-indigo-950/60 px-2 py-0.5 rounded-md border border-indigo-500/20 truncate max-w-[220px]" title={item.bundleId}>
                            {item.bundleId}
                          </span>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                        <span className="font-semibold text-indigo-300">{displayVersionStr}</span>
                        <span>•</span>
                        <span>{formatFileSize(item.size)}</span>
                        {item.createdAt && (
                          <>
                            <span>•</span>
                            <span className="text-slate-300 font-medium inline-flex items-center gap-1">
                              <Clock className="w-3 h-3 text-sky-400" />
                              {(() => {
                                const date = new Date(item.createdAt);
                                const now = new Date();
                                const isToday = date.toDateString() === now.toDateString();
                                const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
                                return isToday ? `Today at ${timeStr}` : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${timeStr}`;
                              })()}
                            </span>
                          </>
                        )}
                        <span>•</span>
                        <span className="text-[10px] px-2 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-slate-300">
                          {item.uploadType === 'PRIVATE' ? 'Private Storage' : 'Public Storage'}
                        </span>
                      </div>
                      {item.description && (
                        <p className="text-xs text-slate-400 mt-1 truncate max-w-md" title={item.description}>
                          {item.description}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Actions: Copy Share Link & Delete */}
                  <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                    <button
                      onClick={() => handleCopyRecentLink(item.id, item.shortCode)}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-300 text-xs font-semibold border border-indigo-500/30 transition-all"
                      title="Copy Share Link"
                    >
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy Link</span>
                    </button>

                    <a
                      href={qrService.getFileUrl(item.id, item.shortCode)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="p-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 transition-colors"
                      title="View Share Page"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>

                    <button
                      onClick={() => handleDeleteRecent(item.id, item.name)}
                      className="p-1.5 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 hover:text-rose-300 border border-rose-500/30 transition-colors"
                      title="Delete Build"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Info notice about direct browser upload and secure transfer */}
      <div className="p-4 rounded-2xl bg-indigo-950/30 border border-indigo-500/20 text-xs text-slate-300 flex items-start gap-3">
        <ShieldAlert className="w-5 h-5 text-indigo-400 shrink-0 mt-0.5" />
        <div className="space-y-1">
          <p className="font-semibold text-indigo-200">
            Privacy & Automatic Auto-Deletion Architecture
          </p>
          <p className="text-slate-400 leading-relaxed">
            Build Drop Air transfers files directly with chunked upload acceleration without third-party servers. Files are stored securely and automatically removed after the 1-month expiration window.
          </p>
        </div>
      </div>
    </div>
  );
};
