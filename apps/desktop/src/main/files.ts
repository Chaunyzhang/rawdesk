import { BrowserWindow, dialog, type OpenDialogOptions } from 'electron';
import { fileChannels } from '../preload/files.js';
import type { Shell } from './shell.js';

const options: OpenDialogOptions = { title: '选文件', buttonLabel: '放进对话', properties: ['openFile', 'multiSelections'] };
// Account profiles usually live in hidden folders (~/.rawdesk-claude), so hidden folders are shown.
const directory: OpenDialogOptions = { title: '选择目录', buttonLabel: '选择', properties: ['openDirectory', 'createDirectory', 'showHiddenFiles'] };

// The system file dialog, attached to the window that asked. Only returns paths; reads nothing.
export function mountFiles(shell: Pick<Shell, 'handle'>): void {
  shell.handle(fileChannels.pick, async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : result.filePaths;
  });
  shell.handle(fileChannels.pickDirectory, async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = window ? await dialog.showOpenDialog(window, directory) : await dialog.showOpenDialog(directory);
    return result.canceled ? undefined : result.filePaths[0];
  });
}
