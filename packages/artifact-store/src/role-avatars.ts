import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RoleAvatarImage, RoleAvatarRef } from '@rawdesk/contracts/organization';

const byteLimit = 256 * 1024;
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function invalid(field: 'size' | 'format'): never {
  throw Object.assign(new Error('Invalid role avatar'), {
    code: 'INVALID_ARGUMENT', location: 'params.avatar.' + field, retry: 'correctInput',
  });
}

function imageType(bytes: Buffer): RoleAvatarRef['mediaType'] | undefined {
  if (bytes.length >= 57 && bytes.subarray(0, 16).equals(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')) &&
      bytes.readUInt32BE(16) > 0 && bytes.readUInt32BE(20) > 0 &&
      bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082', 'hex'))) {
    let hasData = false;
    let offset = 33;
    for (; offset + 12 <= bytes.length - 12;) {
      const next = offset + 12 + bytes.readUInt32BE(offset);
      if (next > bytes.length - 12) break;
      if (bytes.toString('latin1', offset + 4, offset + 8) === 'IDAT' && next > offset + 12) hasData = true;
      offset = next;
    }
    if (hasData && offset === bytes.length - 12) return 'image/png';
  }
  if (bytes.length >= 14 && bytes.readUInt16BE(0) === 0xffd8 && bytes.readUInt16BE(bytes.length - 2) === 0xffd9) {
    let hasFrame = false;
    for (let offset = 2; offset + 4 <= bytes.length - 2;) {
      if (bytes[offset++] !== 0xff) break;
      while (offset < bytes.length - 2 && bytes[offset] === 0xff) offset++;
      const marker = bytes[offset++]!;
      if (offset + 2 > bytes.length - 2) break;
      const size = bytes.readUInt16BE(offset);
      const next = offset + size;
      if (size < 2 || next >= bytes.length - 2) break;
      if (marker === 0xda) {
        if (hasFrame && size >= 8) return 'image/jpeg';
        break;
      }
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) &&
          size >= 11 && bytes.readUInt16BE(offset + 3) > 0 && bytes.readUInt16BE(offset + 5) > 0) hasFrame = true;
      offset = next;
    }
  }
  if (bytes.length >= 20 && bytes.toString('latin1', 0, 4) === 'RIFF' &&
      bytes.readUInt32LE(4) === bytes.length - 8 && bytes.toString('latin1', 8, 12) === 'WEBP') {
    const first = bytes.toString('latin1', 12, 16);
    if (!['VP8 ', 'VP8L', 'VP8X'].includes(first)) return;
    let hasImage = false;
    let offset = 12;
    for (; offset + 8 <= bytes.length;) {
      const size = bytes.readUInt32LE(offset + 4);
      const next = offset + 8 + size + (size % 2);
      if (next > bytes.length) break;
      const type = bytes.toString('latin1', offset, offset + 4);
      if ((type === 'VP8 ' && size > 10) || (type === 'VP8L' && size > 5) || (type === 'ANMF' && size > 24)) hasImage = true;
      offset = next;
    }
    if (hasImage && offset === bytes.length) return 'image/webp';
  }
}

function syncDirectory(path: string) {
  // The portable Node file handle API cannot flush directories on Windows.
  if (process.platform === 'win32') return;
  const handle = openSync(path, 'r');
  try { fsyncSync(handle); } finally { closeSync(handle); }
}

export function roleAvatars(companyDirectory: string) {
  const artifacts = join(companyDirectory, 'artifacts');
  const directory = join(artifacts, 'avatars');
  return {
    prepare(bytesBase64: string) {
      if (bytesBase64.length > Math.ceil(byteLimit / 3) * 4) invalid('size');
      const bytes = Buffer.from(bytesBase64, 'base64');
      if (bytes.length > byteLimit) invalid('size');
      const mediaType = imageType(bytes);
      if (!mediaType || bytes.toString('base64') !== bytesBase64) invalid('format');
      const ref: RoleAvatarRef = { digest: sha256(bytes), mediaType, byteLength: bytes.length };
      return { ref, publish() {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        const staged = join(directory, randomUUID() + '.tmp');
        try {
          writeFileSync(staged, bytes, { flag: 'wx', mode: 0o600, flush: true });
          try { linkSync(staged, join(directory, ref.digest)); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
          for (const path of [directory, artifacts, dirname(artifacts)]) syncDirectory(path);
        } finally { rmSync(staged, { force: true }); }
      } };
    },
    read(ref: RoleAvatarRef): RoleAvatarImage {
      const bytes = readFileSync(join(directory, ref.digest));
      if (bytes.length !== ref.byteLength || sha256(bytes) !== ref.digest) throw new Error('Stored role avatar does not match its reference');
      return { ref, bytesBase64: bytes.toString('base64') };
    },
  };
}
