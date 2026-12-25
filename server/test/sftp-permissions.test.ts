import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, stat, writeFile as seed } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { SFTPWrapper } from 'ssh2';
import { describe, expect, it, vi } from 'vitest';
import { uploadFile, writeFile } from '../src/ssh/sftp.js';

// Exercise ssh2's actual write methods. Only replace the SSH channel transport.
const { SFTP } = createRequire(import.meta.url)('ssh2/lib/protocol/SFTP.js');
const server = ['/usr/lib/openssh/sftp-server', '/usr/libexec/openssh/sftp-server'].find(p => existsSync(p));

describe.skipIf(!server)('OpenSSH file permissions', () => {
  it.each(['0077', '0022', '0027', '0002'])('respects umask %s and preserves existing modes', async mask => {
    const dir = await mkdtemp(join(tmpdir(), 'sc-permissions-'));
    const child = spawn(server!, ['-u', mask], { cwd: dir });
    const exited = once(child, 'close');
    const sftp = new SFTP({
      _protocol: { channelData: (_id: number, data: Buffer) => child.stdin.write(data) },
    }, { outgoing: { state: 'open', window: 1 << 24, packetSize: 32768 } });
    child.stdout.on('data', data => sftp.push(data));
    try {
      const ready = once(sftp, 'ready');
      sftp._init();
      await ready;
      const permissions = async (name: string) => (await stat(join(dir, name))).mode & 0o777;
      const expected = 0o666 & ~parseInt(mask, 8);
      const changeMode = vi.spyOn(sftp, 'fchmod');
      const changePathMode = vi.spyOn(sftp, 'chmod');
      await writeFile(sftp, 'empty', '');
      expect(await permissions('empty')).toBe(expected);
      await uploadFile(sftp, 'zero', Readable.from([]));
      expect(await permissions('zero')).toBe(expected);
      const binary = Buffer.alloc(128 * 1024, 0xab);
      await uploadFile(sftp, 'new', Readable.from([binary]));
      expect(await permissions('new')).toBe(expected);
      expect((await readFile(join(dir, 'new'))).equals(binary)).toBe(true);
      const target = join(dir, 'existing');
      await seed(target, 'old');
      for (const mode of [0o600, 0o640, 0o644, 0o755]) {
        await chmod(target, mode);
        await writeFile(sftp, 'existing', 'мир');
        expect(await permissions('existing')).toBe(mode);
        await writeFile(sftp, 'existing', '!', true);
        expect(await permissions('existing')).toBe(mode);
        expect(await readFile(target, 'utf8')).toBe('мир!');
        await uploadFile(sftp, 'existing', Readable.from([Buffer.from('replacement')]));
        expect(await permissions('existing')).toBe(mode);
        expect(await readFile(target, 'utf8')).toBe('replacement');
      }
      expect(changeMode).not.toHaveBeenCalled();
      expect(changePathMode).not.toHaveBeenCalled();
    } finally {
      child.stdin.end();
      await exited;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('SFTP write errors', () => {
  function deniedOpen(_path: string, _flags: string, _mode: number, cb: (err: Error) => void) {
    cb(new Error('denied'));
  }

  it('propagates a failed text write', async () => {
    const sftp: SFTPWrapper = Object.create(SFTP.prototype);
    Object.assign(sftp, { open: deniedOpen });
    await expect(writeFile(sftp, '/note', 'text')).rejects.toThrow('denied');
  });

  it('does not create a stream or close a handle if OPEN fails', async () => {
    const sftp: SFTPWrapper = Object.create(SFTP.prototype);
    const close = vi.spyOn(sftp, 'close');
    const stream = vi.spyOn(sftp, 'createWriteStream');
    Object.assign(sftp, { open: deniedOpen });
    await expect(uploadFile(sftp, '/upload', Readable.from([]))).rejects.toThrow('denied');
    expect(stream).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });
});

describe('SFTP upload handle ownership', () => {
  it.each(['success', 'write', 'close', 'abort', 'constructor'])('closes once on %s', async scenario => {
    const handle = Buffer.from('test');
    const sftp: SFTPWrapper = Object.create(SFTP.prototype);
    const close = vi.fn((_h, cb) => setImmediate(cb, scenario === 'close' ? new Error('close') : null));
    Object.assign(sftp, {
      open: (_path: string, _flag: string, _mode: number, cb: (err: null, handle: Buffer) => void) => cb(null, handle),
      write: (_h: Buffer, _data: Buffer, _start: number, length: number, _pos: number, cb: (err: Error | null, n: number) => void) =>
        queueMicrotask(() => cb(scenario === 'write' ? new Error('write') : null, length)),
      close,
    });
    if (scenario === 'constructor') {
      vi.spyOn(sftp, 'createWriteStream').mockImplementation(() => { throw new Error('constructor'); });
    }
    const source = Readable.from((async function* () {
      yield Buffer.from('data');
      if (scenario === 'abort') throw new Error('abort');
    })());
    const result = uploadFile(sftp, '/upload', source);
    if (scenario === 'success') await result;
    else await expect(result).rejects.toThrow(scenario);
    expect(close).toHaveBeenCalledExactlyOnceWith(handle, expect.any(Function));
  });
});
