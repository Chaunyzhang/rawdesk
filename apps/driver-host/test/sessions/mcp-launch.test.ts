import { expect, it } from 'vitest';
import { commandExtensions, launchCommand, launchEnvironment } from '../../src/mcp-launch.js';

// What an Agent program may hand a local server: its whole environment (test values only).
const handed = {
  HOME: 'h', LOGNAME: 'l', PATH: 'p', SHELL: 's', TERM: 't', USER: 'u',
  APPDATA: 'a', HOMEDRIVE: 'C:', HOMEPATH: '\\u', LOCALAPPDATA: 'la', PROCESSOR_ARCHITECTURE: 'AMD64', SystemDrive: 'C:',
  SystemRoot: 'C:\\Windows', TEMP: 'tmp', USERNAME: 'u', USERPROFILE: 'C:\\u', ProgramFiles: 'C:\\pf', ComSpec: 'cmd', PATHEXT: '.EXE',
  RAWDESK_SESSION_TOKEN: 'test-session', CLAUDE_CODE_OAUTH_TOKEN: 'test-account', MCP_SECRET_A: 'test-notes', MCP_SECRET_B: 'test-billing',
  NOTES_TOKEN: 'test-notes',
};

it('keeps the basic variables of each platform, as the MCP SDK passes them, and the server\'s own', () => {
  expect(Object.keys(launchEnvironment(handed, ['NOTES_TOKEN'], 'darwin')).sort())
    .toEqual(['HOME', 'LOGNAME', 'NOTES_TOKEN', 'PATH', 'SHELL', 'TERM', 'USER']);
  expect(Object.keys(launchEnvironment(handed, ['NOTES_TOKEN'], 'linux')).sort())
    .toEqual(['HOME', 'LOGNAME', 'NOTES_TOKEN', 'PATH', 'SHELL', 'TERM', 'USER']);
  // Windows names ignore case: SystemRoot is SYSTEMROOT.
  expect(Object.keys(launchEnvironment(handed, ['notes_token'], 'win32')).sort()).toEqual(['APPDATA', 'HOMEDRIVE', 'HOMEPATH',
    'LOCALAPPDATA', 'NOTES_TOKEN', 'PATH', 'PROCESSOR_ARCHITECTURE', 'ProgramFiles', 'SystemDrive', 'SystemRoot', 'TEMP', 'USERNAME',
    'USERPROFILE']);
});

it('starts a .cmd or .bat server on Windows through cmd.exe with each argument quoted as cross-spawn quotes it', () => {
  const args = ['-y', '@acme/notes@1', 'a b', 'say "hi"\\', '100%', 'x&y|z', 'C:\\dir\\'];
  expect(launchCommand('npx', args, 'win32', 'C:\\Windows\\system32\\cmd.exe', 'C:\\Program Files\\nodejs\\npx.cmd')).toEqual({
    file: 'C:\\Windows\\system32\\cmd.exe', verbatim: true, args: ['/d', '/e:on', '/v:off', '/s', '/c',
      '""C:\\Program Files\\nodejs\\npx.cmd" "-y" "@acme/notes@1" "a b" "say ""hi""\\\\" "100%%cd:~,%" "x&y|z" "C:\\dir\\\\""'] });
  expect(() => launchCommand('tool', ['a\nb'], 'win32', 'cmd.exe', 'C:\\bin\\tool.BAT')).toThrow(TypeError);
  // A program file, a command not found, and every other platform start as they are.
  expect(launchCommand('python', ['-m', 'srv'], 'win32', 'cmd.exe', 'C:\\py\\python.exe')).toEqual({ file: 'C:\\py\\python.exe', args: ['-m', 'srv'], verbatim: false });
  expect(launchCommand('npx', ['-y'], 'win32', 'cmd.exe')).toEqual({ file: 'npx', args: ['-y'], verbatim: false });
  expect(launchCommand('notes-mcp', ['--serve'], 'linux')).toEqual({ file: 'notes-mcp', args: ['--serve'], verbatim: false });
});

it('tries only the PATHEXT extensions for a bare name on Windows, so npx finds npx.cmd and not the sh shim, and takes a name with one as written', () => {
  const pathExt = '.COM;.EXE;.BAT;.CMD';
  expect(commandExtensions('npx', 'win32', pathExt)).toEqual(['.COM', '.EXE', '.BAT', '.CMD']);
  expect(commandExtensions('npx.cmd', 'win32', pathExt)).toEqual(['']);
  expect(commandExtensions('server.js', 'win32', pathExt)).toEqual(['.COM', '.EXE', '.BAT', '.CMD']);
  expect(commandExtensions('npx', 'darwin', pathExt)).toEqual(['']);
});
