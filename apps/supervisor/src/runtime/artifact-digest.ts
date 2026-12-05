import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink, realpath } from 'node:fs/promises';
import { isAbsolute, join, sep, win32 } from 'node:path';
import type { BuildManifest } from '@rawdesk/contracts/update';

const graphemes = new Intl.Segmenter();

function manifestEntryPath(path: string) {
  // Foundation URL.path uses macOS filesystem decomposition (NFD with
  // Apple's three excluded Unicode ranges). Link contents use their original bytes.
  const decomposed = path.replace(/(?:[^\u2000-\u2fff\uf900-\ufaff\u{2f800}-\u{2faff}]|\p{M})+/gu,
    run => run.normalize('NFD'));
  // Swift drops the root plus one Character. A leading combining mark may
  // belong to the same grapheme as that separator.
  const suffix = '/' + decomposed;
  return suffix.slice(graphemes.segment(suffix).containing(0)!.segment.length);
}

type DigestFormat = Pick<BuildManifest, 'artifactDigestFormat' | 'executablePaths'>;

export function executableNames(paths: readonly string[]) {
  const normalized = new Set(paths.map(path => path.normalize('NFC')));
  if (normalized.size !== paths.length) throw new Error('Duplicate normalized executable path');
  return normalized;
}

export function portableName(relative: string, rawName: Buffer) {
  if (!isUtf8(rawName) || relative.includes('\\') || /^[A-Za-z]:/.test(relative)) throw new Error('Invalid portable path');
  return relative.normalize('NFC');
}

interface Entry {
  path: string;
  name: string;
  kind: 'file' | 'directory' | 'link';
  mode: number;
  length: number;
  link?: Buffer;
}

async function* entries(root: string, parent: string, portable: boolean): AsyncGenerator<Entry> {
  const names = await readdir(join(root, parent), { encoding: 'buffer' });
  for (const bytes of names.sort(Buffer.compare)) {
    const name = bytes.toString('utf8');
    if (!parent && name === 'build-manifest.json') continue;
    const relative = parent ? parent + '/' + name : name;
    const path = join(root, relative);
    const stat = await lstat(path);
    const common = { path, name: portable ? portableName(relative, bytes) : manifestEntryPath(relative), mode: stat.mode };
    if (stat.isDirectory()) {
      yield { ...common, kind: 'directory', length: 0 };
      yield* entries(root, relative, portable);
    } else if (stat.isFile()) {
      yield { ...common, kind: 'file', length: stat.size };
    } else if (stat.isSymbolicLink()) {
      const link = await readlink(path, { encoding: 'buffer' });
      const text = link.toString('utf8');
      if (isAbsolute(text) || (portable && win32.parse(text).root) || !(await realpath(path)).startsWith(root + sep)) {
        throw new Error('Invalid version payload link: ' + relative);
      }
      yield { ...common, kind: 'link', length: link.length, link };
    } else {
      throw new Error('Unsupported version payload entry: ' + relative);
    }
  }
}

// The Mac v1 stream walks each directory in raw name order. Portable v2 orders
// the whole inventory by its NFC path and takes execute bits from the manifest.
export async function artifactDigest(directory: string, format: DigestFormat) {
  const root = await realpath(directory);
  const portable = format.artifactDigestFormat === 'portable-v2';
  const files = entries(root, '', portable);
  const signed = executableNames(format.executablePaths ?? []);
  const hash = createHash('sha256');
  let inventory: AsyncIterable<Entry> | Entry[] = files;
  if (portable) {
    const sorted: { key: Buffer; entry: Entry }[] = [];
    for await (const entry of files) sorted.push({ key: Buffer.from(entry.name), entry });
    sorted.sort((a, b) => Buffer.compare(a.key, b.key));
    inventory = sorted.map(({ entry }) => entry);
  }
  let previous: string | undefined;
  for await (const entry of inventory) {
    if (portable && entry.name === previous) throw new Error('Duplicate normalized payload path: ' + entry.name);
    previous = entry.name;
    const mode = portable ? Number(signed.delete(entry.name)) : entry.mode & 0o111;
    const header = Buffer.from(JSON.stringify([entry.name, entry.kind, mode, entry.length]));
    const size = Buffer.alloc(8);
    size.writeBigUInt64BE(BigInt(header.length));
    hash.update(size).update(header);
    if (entry.link) hash.update(entry.link);
    if (entry.kind === 'file') {
      for await (const chunk of createReadStream(entry.path)) hash.update(chunk);
    }
  }
  if (signed.size) throw new Error('Executable path is absent from the payload');
  return hash.digest('hex');
}
