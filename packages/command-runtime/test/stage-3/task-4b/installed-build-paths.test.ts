import { expect, it } from 'vitest';
import { installedBuildPaths, runtimeBuildId } from '../../../src/update-ports.js';

const digest = 'ab'.repeat(32);
const build = { buildId: 'build-2026.12', artifactDigest: digest };
const selected = 'build-2026.12-' + digest;

it('locates the installed Windows build and reports the selected directory basename', () => {
  const directory = 'versions\\' + selected;
  expect(installedBuildPaths(build, 'win32')).toEqual({
    current: 'current',
    directory,
    manifest: directory + '\\build-manifest.json',
    desktop: directory + '\\RawDesk.exe',
    updater: directory + '\\bin\\RawDeskUpdater.exe',
  });
  expect(runtimeBuildId(build, 'win32')).toBe(selected);
});

it('locates the installed Linux build and reports the selected directory basename', () => {
  const directory = 'versions/' + selected;
  expect(installedBuildPaths(build, 'linux')).toEqual({
    current: 'current',
    directory,
    manifest: directory + '/build-manifest.json',
    desktop: directory + '/rawdesk',
    updater: directory + '/bin/RawDeskUpdater',
  });
  expect(runtimeBuildId(build, 'linux')).toBe(selected);
});

it('keeps the macOS on-disk paths and runtime ID', () => {
  const directory = 'versions/' + selected;
  expect(installedBuildPaths(build, 'darwin')).toEqual({
    current: 'current',
    directory,
    manifest: directory + '/build-manifest.json',
    desktop: directory + '/RawDesk.app',
    updater: directory + '/bin/RawDeskUpdater',
  });
  expect(runtimeBuildId(build, 'darwin')).toBe(selected);
});
