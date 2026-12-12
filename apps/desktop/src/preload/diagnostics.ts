import { contextBridge, ipcRenderer, type IpcRenderer } from 'electron';

// The page's only way to the local diagnostic log. The main process keeps allowlisted fields only.
export const diagnosticsChannels = { report: 'diagnostics:report' } as const;
export const diagnosticsGlobal = 'rawdeskDiagnostics';

export type DiagnosticsReport =
  | { kind: 'fault'; code: string; stack?: string; segment?: string; commandId?: string; correlationId?: string; method?: string }
  | { kind: 'timing'; segment: string; durationMs: number; result?: string; commandId?: string };

export interface DiagnosticsApi {
  report(report: DiagnosticsReport): Promise<void>;
}

declare global {
  interface Window {
    [diagnosticsGlobal]: DiagnosticsApi;
  }
}

export function createDiagnosticsApi(ipc: Pick<IpcRenderer, 'invoke'>): DiagnosticsApi {
  return { report: report => ipc.invoke(diagnosticsChannels.report, report) };
}

export function exposeDiagnosticsApi(): void {
  contextBridge.exposeInMainWorld(diagnosticsGlobal, createDiagnosticsApi(ipcRenderer));
}
