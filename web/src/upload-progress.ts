// Pure upload queue accounting, shared by FilesPage and covered by the server
// test runner (the log-buffer/alerts pure-module precedent).

export interface UploadProgressTotals {
  /** Bytes actually handed to the network layer across the queue. */
  bytesSent: number;
  /** Planned total size of the queue. */
  bytesTotal: number;
  /** Files fully settled (successfully or with an error). */
  processedFiles: number;
  /** Settled files that failed; their unsent bytes stay out of bytesSent. */
  failedFiles: number;
}

/**
 * Progress of a sequential upload queue. A failed file contributes only the
 * bytes actually reported as sent; its unsent remainder is never counted as
 * progress. A fully transferred file counts its size even if the server then
 * rejects it, while failedFiles records the error separately.
 */
export class UploadQueueTracker {
  readonly bytesTotal: number;
  private settledBytes = 0;
  private processedFiles = 0;
  private failedFiles = 0;
  private active = false;
  private currentSize = 0;
  private currentSent = 0;
  private currentFullySent = false;

  constructor(files: ReadonlyArray<{ size: number }>) {
    this.bytesTotal = files.reduce((sum, file) => sum + Math.max(0, file.size), 0);
  }

  beginFile(size: number): void {
    this.currentSize = Math.max(0, size);
    this.currentSent = 0;
    this.currentFullySent = false;
    this.active = true;
  }

  /** Records bytes sent for the current file (monotonic, clamped to its size). */
  reportProgress(loaded: number): UploadProgressTotals {
    if (this.active && !this.currentFullySent) {
      this.currentSent = Math.max(this.currentSent, Math.min(Math.max(0, loaded), this.currentSize));
    }
    return this.snapshot();
  }

  /** The request body has been fully sent; the server is still processing it. */
  reportFullySent(): UploadProgressTotals {
    if (this.active) {
      this.currentSent = this.currentSize;
      this.currentFullySent = true;
    }
    return this.snapshot();
  }

  completeFile(): UploadProgressTotals {
    if (this.active) {
      this.settledBytes += this.currentSize;
      this.processedFiles += 1;
      this.endCurrentFile();
    }
    return this.snapshot();
  }

  failFile(): UploadProgressTotals {
    if (this.active) {
      this.settledBytes += this.currentSent;
      this.processedFiles += 1;
      this.failedFiles += 1;
      this.endCurrentFile();
    }
    return this.snapshot();
  }

  snapshot(): UploadProgressTotals {
    const current = this.active ? this.currentSent : 0;
    return {
      bytesSent: Math.min(this.bytesTotal, this.settledBytes + current),
      bytesTotal: this.bytesTotal,
      processedFiles: this.processedFiles,
      failedFiles: this.failedFiles,
    };
  }

  private endCurrentFile(): void {
    this.active = false;
    this.currentSize = 0;
    this.currentSent = 0;
    this.currentFullySent = false;
  }
}

/**
 * Queue progress in percent; null means the total is unknown/zero
 * (indeterminate bar). Floor keeps 100% for the moment all bytes are sent.
 */
export function uploadPercent(bytesSent: number, bytesTotal: number): number | null {
  if (bytesTotal <= 0) return null;
  return Math.max(0, Math.min(100, Math.floor((bytesSent / bytesTotal) * 100)));
}

export type UploadPhase = 'uploading' | 'processing';
export type UploadKind = 'files' | 'archive';

export interface UploadStatus extends UploadProgressTotals {
  kind: UploadKind;
  phase: UploadPhase;
  fileName: string;
  fileIndex: number;
  fileCount: number;
}

export interface UploadStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => UploadStatus | null;
  set: (status: UploadStatus | null) => void;
}

/**
 * Tiny external store for upload progress: per-event updates re-render only
 * the status bar (via useSyncExternalStore), not the files table.
 */
export function createUploadStore(): UploadStore {
  let snapshot: UploadStatus | null = null;
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    set: (status) => {
      snapshot = status;
      for (const listener of listeners) listener();
    },
  };
}
