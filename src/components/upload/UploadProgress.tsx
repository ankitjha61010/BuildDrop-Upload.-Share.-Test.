import React from 'react';
import { UploadProgressInfo } from '../../types';
import { formatFileSize } from '../../utils/fileType';
import { formatSpeed, formatEta } from '../../utils/transferSpeed';
import { Pause, Play, X, Zap, Clock, HardDrive, CheckCircle2, AlertTriangle, CloudUpload } from 'lucide-react';

interface UploadProgressProps {
  progressInfo: UploadProgressInfo;
  fileName: string;
  onPause?: () => void;
  onResume?: () => void;
  onCancel?: () => void;
}

export const UploadProgress: React.FC<UploadProgressProps> = ({
  progressInfo,
  fileName,
  onPause,
  onResume,
  onCancel,
}) => {
  const {
    status,
    progress,
    uploadedBytes,
    totalBytes,
    speed,
    estimatedSecondsLeft,
    error,
  } = progressInfo;

  const formatSize = formatFileSize;

  const isPaused = status === 'paused';
  const isUploading = status === 'uploading' || status === 'preparing';

  return (
    <div className="h-full flex flex-col justify-between p-5 sm:p-6 rounded-2xl bg-slate-900/75 border border-indigo-500/20 shadow-2xl relative overflow-hidden">
      {/* Background subtle ambient glows */}
      <div className="absolute -top-10 -right-10 w-44 h-44 bg-indigo-500/10 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute -bottom-10 -left-10 w-40 h-40 bg-sky-500/10 rounded-full blur-3xl pointer-events-none" />

      {/* Top Header */}
      <div className="flex items-start justify-between gap-3 mb-4 relative z-10">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span
              className={`w-2 h-2 rounded-full ${
                status === 'failed'
                  ? 'bg-rose-400'
                  : status === 'completed'
                    ? 'bg-emerald-400'
                    : isPaused
                      ? 'bg-amber-400'
                      : 'bg-sky-400 animate-pulse'
              }`}
            />
            <span className="text-[11px] font-bold uppercase tracking-wider text-indigo-300">
              {status === 'preparing' && 'Preparing Upload...'}
              {status === 'uploading' && 'Uploading to Cloud...'}
              {status === 'paused' && 'Upload Paused'}
              {status === 'completed' && 'Upload Complete'}
              {status === 'failed' && 'Upload Failed'}
              {status === 'cancelled' && 'Upload Cancelled'}
            </span>
          </div>
          <h4 className="text-sm sm:text-base font-bold text-white truncate mt-0.5">{fileName}</h4>
        </div>

        {/* Action Controls */}
        <div className="flex items-center gap-2">
          {isUploading && onPause && (
            <button
              onClick={onPause}
              className="p-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 transition-colors"
              title="Pause Upload"
            >
              <Pause className="w-4 h-4" />
            </button>
          )}

          {isPaused && onResume && (
            <button
              onClick={onResume}
              className="p-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white shadow-md shadow-indigo-600/30 transition-colors"
              title="Resume Upload"
            >
              <Play className="w-4 h-4" />
            </button>
          )}

          {(isUploading || isPaused) && onCancel && (
            <button
              onClick={onCancel}
              className="p-2 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-400 border border-rose-500/30 transition-colors"
              title="Cancel Upload"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Production-Grade Cloud Transfer Status Visual */}
      <div className="mb-5 px-4 py-4 rounded-2xl bg-gradient-to-br from-[#0b1120] via-[#0d1428] to-[#080c17] border border-slate-800/90 flex items-center gap-4 relative overflow-hidden shadow-inner">
        {/* Radial Progress Ring + Cloud Icon */}
        <div className="relative w-16 h-16 shrink-0 flex items-center justify-center">
          <svg className="w-16 h-16 -rotate-90" viewBox="0 0 64 64">
            <circle
              cx="32"
              cy="32"
              r="26"
              fill="none"
              stroke="rgba(51, 65, 85, 0.5)"
              strokeWidth="4.5"
            />
            <circle
              cx="32"
              cy="32"
              r="26"
              fill="none"
              stroke={
                status === 'failed'
                  ? '#f43f5e'
                  : status === 'completed'
                    ? '#10b981'
                    : isPaused
                      ? '#f59e0b'
                      : 'url(#ringGrad)'
              }
              strokeWidth="4.5"
              strokeLinecap="round"
              strokeDasharray={2 * Math.PI * 26}
              strokeDashoffset={2 * Math.PI * 26 * (1 - Math.max(progress, isUploading ? 4 : 0) / 100)}
              className="transition-all duration-300"
            />
            <defs>
              <linearGradient id="ringGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#818cf8" />
                <stop offset="100%" stopColor="#38bdf8" />
              </linearGradient>
            </defs>
          </svg>

          <div
            className={`absolute inset-2 rounded-full flex items-center justify-center ${
              status === 'failed'
                ? 'bg-rose-500/10 text-rose-400'
                : status === 'completed'
                  ? 'bg-emerald-500/15 text-emerald-400'
                  : isPaused
                    ? 'bg-amber-500/10 text-amber-400'
                    : 'bg-indigo-500/10 text-sky-300'
            }`}
          >
            {status === 'completed' ? (
              <CheckCircle2 className="w-6 h-6" />
            ) : status === 'failed' ? (
              <AlertTriangle className="w-6 h-6" />
            ) : (
              <CloudUpload className={`w-6 h-6 ${isUploading ? 'animate-bounce' : ''}`} />
            )}
          </div>
        </div>

        {/* Live Stream Activity Bars & Status */}
        <div className="flex-1 min-w-0 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-200 truncate">
              {status === 'completed'
                ? 'Synced to Cloud Storage'
                : status === 'failed'
                  ? 'Transfer Interrupted'
                  : isPaused
                    ? 'Transfer Paused'
                    : 'Parallel Cloud Sync Active'}
            </span>
            <span className="text-[11px] font-mono font-bold text-sky-300 shrink-0">
              {progress}%
            </span>
          </div>

          {/* Animated Equalizer / Stream Activity Bars */}
          <div className="flex items-end gap-1 h-5">
            {[0.4, 0.75, 0.55, 0.95, 0.65, 0.85, 0.5, 0.9, 0.6, 0.8, 0.45, 0.7].map((heightRatio, idx) => (
              <span
                key={idx}
                className={`flex-1 rounded-full transition-all duration-300 ${
                  status === 'failed'
                    ? 'bg-rose-500/40'
                    : status === 'completed'
                      ? 'bg-emerald-400/70'
                      : isPaused
                        ? 'bg-amber-400/40'
                        : 'bg-gradient-to-t from-indigo-500/60 to-sky-400/90 animate-pulse'
                }`}
                style={{
                  height: isUploading ? `${Math.round(heightRatio * 100)}%` : status === 'completed' ? '100%' : '30%',
                  animationDelay: `${idx * 90}ms`,
                  animationDuration: '900ms',
                }}
              />
            ))}
          </div>

          <p className="text-[10px] text-slate-400 truncate">
            {isUploading
              ? 'Direct TLS stream • 6 parallel chunks to Backblaze B2'
              : status === 'completed'
                ? 'All chunks verified with SHA-1 checksums'
                : 'Ready to resume'}
          </p>
        </div>
      </div>

      {/* Progress Bar */}
      <div className="space-y-2 mb-4">
        <div className="w-full h-3.5 bg-slate-800/90 rounded-full overflow-hidden p-0.5 border border-slate-700/60 relative">
          <div
            className={`h-full rounded-full transition-all duration-300 relative ${status === 'failed'
              ? 'bg-rose-500'
              : status === 'completed'
                ? 'bg-emerald-500'
                : isPaused
                  ? 'bg-amber-500'
                  : 'bg-gradient-to-r from-indigo-500 via-indigo-400 to-sky-400 animate-pulse-subtle'
              }`}
            style={{ width: `${Math.max(progress, 3)}%` }}
          />
        </div>

        <div className="flex items-center justify-between text-xs text-slate-300 font-medium">
          <span className="font-mono text-indigo-300 font-bold text-sm">{progress}%</span>
          <span className="font-mono">
            {formatSize(uploadedBytes)} / {formatSize(totalBytes)}
          </span>
        </div>
      </div>

      {/* Live Metrics Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-800 text-xs">
        <div className="flex items-center gap-2 p-2 rounded-lg bg-slate-900/60 border border-slate-800 min-w-0 overflow-hidden">
          <Zap className="w-4 h-4 text-indigo-400 shrink-0" />
          <div className="min-w-0">
            <span className="text-slate-400 text-[10px] block">Speed</span>
            <span className="font-semibold text-slate-200 truncate block">{formatSpeed(speed)}</span>
          </div>
        </div>

        <div className="flex items-center gap-2 p-2 rounded-lg bg-slate-900/60 border border-slate-800 min-w-0 overflow-hidden">
          <Clock className="w-4 h-4 text-sky-400 shrink-0" />
          <div className="min-w-0">
            <span className="text-slate-400 text-[10px] block">Remaining</span>
            <span className="font-semibold text-slate-200 truncate block">{formatEta(estimatedSecondsLeft)}</span>
          </div>
        </div>

        <div className="flex items-center gap-2 p-2 rounded-lg bg-slate-900/60 border border-slate-800 col-span-2 sm:col-span-1 min-w-0 overflow-hidden">
          <HardDrive className="w-4 h-4 text-emerald-400 shrink-0" />
          <div className="min-w-0">
            <span className="text-slate-400 text-[10px] block">Mode</span>
            <span className="font-semibold text-slate-200 truncate block">Chunked (6x)</span>
          </div>
        </div>
      </div>

      {/* Errors or Success Alerts */}
      {error && (
        <div className="mt-4 p-3 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {status === 'completed' && (
        <div className="mt-4 p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>Chunked upload completed! File ready</span>
        </div>
      )}
    </div>
  );
};
