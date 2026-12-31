import { ipcRenderer } from "electron";
import type { SyncConfig } from "../../main/snowSync/transport";
export type SyncStatus = Omit<SyncConfig, "token" | "passphrase"> & {
  running: boolean;
  last: string;
  secure: boolean;
  configured: boolean;
};
export const snowSyncApi = {
  syncStatus: (): Promise<SyncStatus> => ipcRenderer.invoke("snow-sync:status"),
  syncSave: (settings: SyncConfig | null): Promise<SyncStatus> =>
    ipcRenderer.invoke("snow-sync:save", settings),
  syncNow: (): Promise<SyncStatus> => ipcRenderer.invoke("snow-sync:run"),
  syncBusy: (ids: string[]): Promise<void> =>
    ipcRenderer.invoke("snow-sync:busy", ids),
  onSyncChanged: (callback: (ids: string[]) => void) => {
    const listener = (_: Electron.IpcRendererEvent, ids: string[]) =>
      callback(ids);
    ipcRenderer.on("snow-sync:changed", listener);
    return () => {
      ipcRenderer.removeListener("snow-sync:changed", listener);
    };
  },
};
