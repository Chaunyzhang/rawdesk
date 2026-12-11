import { accessSync, constants, statSync } from 'node:fs';
import { posix, win32 } from 'node:path';

// The variables the MCP SDK itself passes to a local server, on Windows and elsewhere. A server gets these and its own.
export function basicVariables(platform: NodeJS.Platform) {
  return platform === 'win32'
    ? ['APPDATA', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'PATH', 'PROCESSOR_ARCHITECTURE', 'SYSTEMDRIVE', 'SYSTEMROOT',
      'TEMP', 'USERNAME', 'USERPROFILE', 'PROGRAMFILES']
    : ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'TERM', 'USER'];
}

// The basic variables and the server's own, out of what the Agent program handed over. Windows names ignore case.
export function launchEnvironment(source: Readonly<Record<string, string | undefined>>, own: readonly string[], platform: NodeJS.Platform) {
  const key = (name: string) => platform === 'win32' ? name.toUpperCase() : name;
  const kept = new Set([...basicVariables(platform), ...own].map(key));
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) if (value !== undefined && kept.has(key(name))) env[name] = value;
  return env;
}

type Search = { path?: string | undefined; cwd: string; platform?: NodeJS.Platform; pathExt?: string | undefined };

function usable(file: string, windows: boolean) {
  try {
    if (!statSync(file).isFile()) return false;
    if (!windows) accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

// On Windows a name without one of the PATHEXT extensions is not runnable (npm's extensionless shim beside npx.cmd is for sh),
// so a bare name tries only the PATHEXT extensions, in order, and a name that already has one is taken as written.
export function commandExtensions(command: string, platform: NodeJS.Platform, pathExt: string | undefined) {
  if (platform !== 'win32') return [''];
  const pathExts = (pathExt || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  return pathExts.some(ext => ext.toUpperCase() === win32.extname(command).toUpperCase()) ? [''] : pathExts;
}

// The file a command names where the vendor's own spawn would look: a path as written (relative to the working directory),
// or a bare name in each directory of PATH, on Windows also with each PATHEXT extension.
export function resolveCommand(command: string, { path: searchPath = '', cwd, platform = process.platform, pathExt = process.env.PATHEXT }: Search) {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const extensions = commandExtensions(command, platform, pathExt);
  const directories = /[\\/]/.test(command) || (windows && /^[A-Za-z]:/.test(command)) ? [cwd]
    : searchPath.split(path.delimiter).map(item => windows ? item.replace(/^"(.*)"$/, '$1') : item).filter(item => path.isAbsolute(item));
  for (const directory of directories) for (const extension of extensions) {
    const file = path.resolve(directory, command + extension);
    if (usable(file, windows)) return file;
  }
}

// The quoting cross-spawn gives a batch file's arguments, which cmd.exe parses twice: the whole argument in double quotes,
// a quote inside doubled, backslashes before a quote or the end doubled, and each % broken up so no %NAME% expands.
const noExpansion = (text: string) => text.replace(/%/g, '%%cd:~,%');

function batchArgument(arg: string) {
  let quoted = '"';
  let backslashes = 0;
  for (const char of arg) {
    if (char === '\\') { backslashes += 1; continue; }
    quoted += '\\'.repeat(char === '"' ? backslashes * 2 : backslashes) + (char === '"' ? '""' : char);
    backslashes = 0;
  }
  return noExpansion(quoted + '\\'.repeat(backslashes * 2) + '"');
}

// How to start the server. Node refuses to start a .cmd or .bat file directly on Windows, so such a file runs through
// cmd.exe as cross-spawn runs it: by its full path, each argument quoted for a batch file, with command extensions on
// (needed to stop % expanding) and delayed expansion off. cmd.exe cannot take a line break in a command; that is refused.
// Anything else starts as it is.
export function launchCommand(command: string, args: readonly string[], platform: NodeJS.Platform, comspec?: string, file?: string) {
  if (platform !== 'win32' || !file || !/\.(?:bat|cmd)$/i.test(file.replace(/[.\s]+$/, '')))
    return { file: file ?? command, args: [...args], verbatim: false };
  if ([file, ...args].some(text => /[\r\n]/.test(text))) throw new TypeError('A batch file cannot take a line break through cmd.exe');
  const line = ['"' + noExpansion(win32.normalize(file)) + '"', ...args.map(batchArgument)].join(' ');
  return { file: comspec || 'cmd.exe', args: ['/d', '/e:on', '/v:off', '/s', '/c', '"' + line + '"'], verbatim: true };
}
