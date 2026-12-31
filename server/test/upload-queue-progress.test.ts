import { describe, expect, it, vi } from 'vitest';
// Pure client-side upload queue accounting, covered by the server runner
// directly (the log-buffer/alerts pure-module precedent).
import {
  UploadQueueTracker,
  createUploadStore,
  uploadPercent,
  type UploadStatus,
} from '../../web/src/upload-progress.js';

const KB = 1024;
const MB = 1024 * KB;

describe('UploadQueueTracker', () => {
  it('does not count unsent bytes of a file that failed mid-transfer', () => {
    const tracker = new UploadQueueTracker([{ size: 10 * MB }, { size: KB }]);
    expect(tracker.bytesTotal).toBe(10 * MB + KB);

    tracker.beginFile(10 * MB);
    expect(tracker.reportProgress(4 * MB)).toEqual({
      bytesSent: 4 * MB,
      bytesTotal: 10 * MB + KB,
      processedFiles: 0,
      failedFiles: 0,
    });
    expect(tracker.failFile()).toEqual({
      bytesSent: 4 * MB,
      bytesTotal: 10 * MB + KB,
      processedFiles: 1,
      failedFiles: 1,
    });

    // Starting the second file must not jump progress to 100%: only the 4 MiB
    // actually sent for the failed file count toward the queue.
    tracker.beginFile(KB);
    expect(tracker.snapshot()).toEqual({
      bytesSent: 4 * MB,
      bytesTotal: 10 * MB + KB,
      processedFiles: 1,
      failedFiles: 1,
    });
    expect(tracker.reportProgress(KB)).toEqual({
      bytesSent: 4 * MB + KB,
      bytesTotal: 10 * MB + KB,
      processedFiles: 1,
      failedFiles: 1,
    });
    expect(uploadPercent(4 * MB, 10 * MB + KB)).toBeLessThan(100);
  });

  it('keeps progress at zero when the first file fails before sending a byte', () => {
    const tracker = new UploadQueueTracker([{ size: 10 * MB }, { size: KB }]);
    tracker.beginFile(10 * MB);
    expect(tracker.failFile()).toMatchObject({ bytesSent: 0, processedFiles: 1, failedFiles: 1 });

    tracker.beginFile(KB);
    expect(tracker.snapshot()).toMatchObject({ bytesSent: 0, failedFiles: 1 });
    expect(uploadPercent(tracker.snapshot().bytesSent, tracker.snapshot().bytesTotal)).toBe(0);
  });

  it('counts a fully transferred file even if the server rejects it', () => {
    const tracker = new UploadQueueTracker([{ size: 10 * MB }]);
    tracker.beginFile(10 * MB);
    tracker.reportProgress(5 * MB);
    expect(tracker.reportFullySent()).toMatchObject({ bytesSent: 10 * MB, failedFiles: 0 });
    expect(tracker.failFile()).toEqual({
      bytesSent: 10 * MB,
      bytesTotal: 10 * MB,
      processedFiles: 1,
      failedFiles: 1,
    });
  });

  it('ignores progress after the body is fully sent and clamps out-of-range values', () => {
    const tracker = new UploadQueueTracker([{ size: 100 }]);
    tracker.beginFile(100);
    expect(tracker.reportProgress(40)).toMatchObject({ bytesSent: 40 });
    expect(tracker.reportProgress(20)).toMatchObject({ bytesSent: 40 });
    expect(tracker.reportProgress(999)).toMatchObject({ bytesSent: 100 });
    expect(tracker.reportProgress(-5)).toMatchObject({ bytesSent: 100 });
    tracker.reportFullySent();
    expect(tracker.reportProgress(1)).toMatchObject({ bytesSent: 100 });
  });

  it('settles successful files with their full size and processed count', () => {
    const tracker = new UploadQueueTracker([{ size: 3 }, { size: 7 }]);
    tracker.beginFile(3);
    tracker.reportProgress(1);
    expect(tracker.completeFile()).toEqual({
      bytesSent: 3,
      bytesTotal: 10,
      processedFiles: 1,
      failedFiles: 0,
    });
    tracker.beginFile(7);
    expect(tracker.reportProgress(5)).toMatchObject({
      bytesSent: 8,
      processedFiles: 1,
      failedFiles: 0,
    });
    expect(tracker.completeFile()).toEqual({
      bytesSent: 10,
      bytesTotal: 10,
      processedFiles: 2,
      failedFiles: 0,
    });
  });

  it('supports an empty or zero-byte queue without producing progress', () => {
    for (const files of [[], [{ size: 0 }]]) {
      const tracker = new UploadQueueTracker(files);
      if (files.length) {
        tracker.beginFile(0);
        expect(tracker.snapshot()).toEqual({
          bytesSent: 0,
          bytesTotal: 0,
          processedFiles: 0,
          failedFiles: 0,
        });
      } else {
        expect(tracker.snapshot().bytesTotal).toBe(0);
      }
    }
  });
});

describe('uploadPercent', () => {
  it('floors the percentage so 100% means every byte was sent', () => {
    expect(uploadPercent(999, 1000)).toBe(99);
    expect(uploadPercent(1000, 1000)).toBe(100);
    expect(uploadPercent(1500, 1000)).toBe(100);
    expect(uploadPercent(-5, 1000)).toBe(0);
  });

  it('returns null for an unknown (zero) total', () => {
    expect(uploadPercent(0, 0)).toBeNull();
    expect(uploadPercent(10, -1)).toBeNull();
  });
});

describe('createUploadStore', () => {
  it('keeps a stable snapshot between updates and notifies only active subscribers', () => {
    const store = createUploadStore();
    const listener = vi.fn();
    expect(store.getSnapshot()).toBeNull();
    const unsubscribe = store.subscribe(listener);
    const status: UploadStatus = {
      kind: 'files',
      phase: 'uploading',
      fileName: 'a.bin',
      fileIndex: 1,
      fileCount: 2,
      bytesSent: 4,
      bytesTotal: 10,
      processedFiles: 0,
      failedFiles: 0,
    };
    store.set(status);
    expect(store.getSnapshot()).toBe(status);
    expect(listener).toHaveBeenCalledTimes(1);
    store.set(status);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    store.set(null);
    expect(store.getSnapshot()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
  });
});
