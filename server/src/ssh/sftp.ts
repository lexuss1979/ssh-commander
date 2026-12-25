import { once } from 'node:events';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { SFTPWrapper, Stats } from 'ssh2';

export interface SftpEntry {
  filename: string;
  longname: string;
  attrs: Stats;
}

function toError(err: Error | undefined, fallback: string): Error {
  return err ?? new Error(fallback);
}

export function readdir(sftp: SFTPWrapper, location: string): Promise<SftpEntry[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(location, (err, list) => {
      if (err) reject(toError(err, 'readdir failed'));
      else resolve(list ?? []);
    });
  });
}

export function stat(sftp: SFTPWrapper, path: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(path, (err, stats) => {
      if (err) reject(toError(err, 'stat failed'));
      else resolve(stats);
    });
  });
}

export function readFile(sftp: SFTPWrapper, path: string, encoding: 'utf8'): Promise<string> {
  return new Promise((resolve, reject) => {
    sftp.readFile(path, encoding, (err, data) => {
      if (err) reject(toError(err, 'read failed'));
      else resolve(String(data));
    });
  });
}

/**
 * Reads the byte range [start, end] (inclusive) via a read stream —
 * file-header sniffing without pulling the whole content.
 */
export function readRange(sftp: SFTPWrapper, path: string, start: number, end: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const stream = sftp.createReadStream(path, { start, end });
    stream.on('data', (d: Buffer) => chunks.push(d));
    stream.on('error', (err: Error | undefined) => reject(toError(err, 'read failed')));
    stream.on('close', () => resolve(Buffer.concat(chunks)));
  });
}

export function writeFile(sftp: SFTPWrapper, path: string, data: string | Buffer, append = false): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.writeFile(path, data, { flag: append ? 'a' : 'w', mode: 0o666 }, (err) => {
      if (err) reject(toError(err, 'write failed'));
      else resolve();
    });
  });
}

export async function uploadFile(sftp: SFTPWrapper, path: string, source: Readable): Promise<void> {
  // ssh2's WriteStream.open() calls fchmod after OPEN, overriding the server's
  // umask and existing permissions. Supply a handle so the stream skips open().
  const handle = await new Promise<Buffer>((resolve, reject) => {
    sftp.open(path, 'w', 0o666, (err, fd) => err ? reject(err) : resolve(fd));
  });

  let stream;
  try {
    stream = sftp.createWriteStream(path, { handle, autoClose: true });
  } catch (err) {
    sftp.close(handle, () => {});
    throw err;
  }
  // ssh2 can finish the writable before the server acknowledges CLOSE.
  await Promise.all([once(stream, 'close'), pipeline(source, stream)]);
}

export function mkdir(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(path, (err) => {
      if (err) reject(toError(err, 'mkdir failed'));
      else resolve();
    });
  });
}

export function rmdir(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rmdir(path, (err) => {
      if (err) reject(toError(err, 'rmdir failed'));
      else resolve();
    });
  });
}

export function unlink(sftp: SFTPWrapper, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(path, (err) => {
      if (err) reject(toError(err, 'unlink failed'));
      else resolve();
    });
  });
}

export function rename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rename(from, to, (err) => {
      if (err) reject(toError(err, 'rename failed'));
      else resolve();
    });
  });
}

export function chmod(sftp: SFTPWrapper, path: string, mode: number): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.chmod(path, mode, (err) => {
      if (err) reject(toError(err, 'chmod failed'));
      else resolve();
    });
  });
}

