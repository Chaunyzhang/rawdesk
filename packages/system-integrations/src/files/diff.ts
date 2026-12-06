import type { FileComparison } from '@rawdesk/contracts/work';

export function editPatch(before: Buffer, after: Buffer, comparison: FileComparison) {
  if (before.equals(after)) return '';
  const label = (side: string, path: string) => JSON.stringify(side + '/' + path);
  const names = '--- ' + label('a', comparison.before.location.relativePath) +
    '\n+++ ' + label('b', comparison.after.location.relativePath) + '\n';
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const decode = (bytes: Buffer) => {
    if (bytes.includes(0)) return;
    try { return text.decode(bytes); } catch { return undefined; }
  };
  const old = decode(before), next = decode(after);
  if (old === undefined || next === undefined) return names + 'Binary files differ\n';
  const lines = (value: string) => value.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(old), b = lines(next);
  let first = 0, tail = 0;
  while (first < Math.min(a.length, b.length) && a[first] === b[first]) first++;
  while (tail < Math.min(a.length, b.length) - first && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const emit = (side: string, row: string) => side + row + (row.endsWith('\n') ? '' : '\n\\ No newline at end of file\n');
  const removed = a.slice(first, a.length - tail), added = b.slice(first, b.length - tail);
  const range = (count: number) => count ? (first + 1) + ',' + count : first + ',0';
  return names + '@@ -' + range(removed.length) + ' +' + range(added.length) + ' @@\n' +
    removed.map(row => emit('-', row)).join('') + added.map(row => emit('+', row)).join('');
}
