import { useSyncExternalStore } from 'react';
import { formatSize } from '../api';
import { useT } from '../i18n';
import { uploadPercent, type UploadStore } from '../upload-progress';

interface Props {
  store: UploadStore;
}

/**
 * Bottom upload status bar. Subscribes to its own store so byte-level
 * progress events re-render only this panel, never the files table.
 */
export function UploadStatusBar({ store }: Props) {
  const status = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const { t } = useT();
  if (!status) return null;

  const percent = uploadPercent(status.bytesSent, status.bytesTotal);
  const phase = status.phase === 'processing'
    ? (status.kind === 'archive' ? t('files.uploadExtracting') : t('files.uploadSaving'))
    : null;
  return (
    <div className="upload-statusbar">
      <span className="spinner upload-spinner" aria-hidden />
      <div className="upload-status-text">
        <span className="upload-status-name" title={status.fileName}>{status.fileName}</span>
        {status.fileCount > 1 && (
          <span className="upload-status-meta">
            {t('files.uploadQueue', { current: status.fileIndex, total: status.fileCount })}
          </span>
        )}
        {status.failedFiles > 0 && (
          <span className="upload-status-failed">
            {t('files.uploadFailed', { n: status.failedFiles })}
          </span>
        )}
        {phase && <span className="upload-status-meta">{phase}</span>}
      </div>
      <div
        className={`upload-progress${percent === null ? ' indeterminate' : ''}`}
        role="progressbar"
        aria-label={`${t('files.uploading')} ${status.fileName}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        {percent !== null && <div className="upload-progress-fill" style={{ width: `${percent}%` }} />}
      </div>
      <div className="upload-status-metrics">
        {percent !== null && <span className="upload-percent">{percent}%</span>}
        <span className="upload-status-meta">
          {formatSize(status.bytesSent)} / {formatSize(status.bytesTotal)}
        </span>
      </div>
    </div>
  );
}
