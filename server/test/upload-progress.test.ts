import { beforeEach, describe, expect, it, vi } from 'vitest';
// The client upload transport is DOM-only; stub XMLHttpRequest and exercise
// progress/error handling directly from the server test runner.
import {
  ApiError,
  setUnauthorizedHandler,
  uploadDirArchive,
  uploadFile,
} from '../../web/src/api.js';

class FakeXHR {
  static instances: FakeXHR[] = [];

  method = '';
  url = '';
  withCredentials = false;
  headers: Record<string, string> = {};
  body: Blob | null = null;
  status = 0;
  statusText = '';
  responseText = '';
  upload: {
    onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null;
    onload: (() => void) | null;
  } = { onprogress: null, onload: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;

  constructor() {
    FakeXHR.instances.push(this);
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.headers[name.toLowerCase()] = value;
  }

  send(body: Blob): void {
    this.body = body;
  }

  progress(loaded: number, total: number): void {
    this.upload.onprogress?.({ lengthComputable: true, loaded, total });
  }

  uploaded(): void {
    this.upload.onload?.();
  }

  respond(status: number, body = '', statusText = ''): void {
    this.status = status;
    this.statusText = statusText;
    this.responseText = body;
    this.onload?.();
  }

  fail(): void {
    this.onerror?.();
  }
}

(globalThis as unknown as { XMLHttpRequest: typeof FakeXHR }).XMLHttpRequest = FakeXHR;

beforeEach(() => {
  FakeXHR.instances = [];
  setUnauthorizedHandler(null);
});

describe('upload progress transport', () => {
  it('posts a file, reports bytes and resolves on 2xx', async () => {
    const onProgress = vi.fn();
    const onUploaded = vi.fn();
    const promise = uploadFile('p1', '/tmp dir', 'a b.bin', new Blob(['0123456789']), {
      onProgress,
      onUploaded,
    });
    const xhr = FakeXHR.instances[0];
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toBe('/api/files/upload?profileId=p1&dir=%2Ftmp+dir&name=a+b.bin');
    expect(xhr.withCredentials).toBe(true);
    expect(xhr.headers['content-type']).toBe('application/octet-stream');

    xhr.progress(4, 10);
    expect(onProgress).toHaveBeenLastCalledWith(4, 10);
    xhr.progress(12, 10);
    expect(onProgress).toHaveBeenLastCalledWith(10, 10);
    xhr.uploaded();
    expect(onProgress).toHaveBeenLastCalledWith(10, 10);
    expect(onUploaded).toHaveBeenCalledTimes(1);

    xhr.respond(200, '{"ok":true}');
    await expect(promise).resolves.toBeUndefined();
  });

  it('reports the archive content type and its bytes', async () => {
    const onProgress = vi.fn();
    const onUploaded = vi.fn();
    const promise = uploadDirArchive('p1', '/opt/app', new Blob([new Uint8Array(6)]), {
      onProgress,
      onUploaded,
    });
    const xhr = FakeXHR.instances[0];
    expect(xhr.url).toBe('/api/files/upload-dir?profileId=p1&path=%2Fopt%2Fapp');
    expect(xhr.headers['content-type']).toBe('application/gzip');

    xhr.progress(2, 6);
    expect(onProgress).toHaveBeenLastCalledWith(2, 6);
    xhr.uploaded();
    expect(onProgress).toHaveBeenLastCalledWith(6, 6);
    expect(onUploaded).toHaveBeenCalledTimes(1);

    xhr.respond(200, '{"ok":true}');
    await expect(promise).resolves.toBeUndefined();
  });

  it('surfaces a JSON error and notifies about an expired session', async () => {
    const unauthorized = vi.fn();
    setUnauthorizedHandler(unauthorized);
    const promise = uploadFile('p1', '/tmp', 'x.bin', new Blob(['x']));
    const xhr = FakeXHR.instances[0];
    xhr.respond(401, JSON.stringify({ error: 'Session expired' }), 'Unauthorized');
    await expect(promise).rejects.toMatchObject({ status: 401, message: 'Session expired' });
    expect(unauthorized).toHaveBeenCalledTimes(1);
  });

  it('falls back to statusText and wraps network failures in ApiError', async () => {
    const rejected = uploadFile('p1', '/tmp', 'bad.bin', new Blob(['x']));
    const xhr = FakeXHR.instances[0];
    xhr.respond(502, '<html>bad gateway</html>', 'Bad Gateway');
    await expect(rejected).rejects.toMatchObject({ status: 502, message: 'Bad Gateway' });

    const offline = uploadFile('p1', '/tmp', 'offline.bin', new Blob(['x']));
    FakeXHR.instances[1].fail();
    const error = await offline.catch((err: unknown) => err);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(0);
  });
});
