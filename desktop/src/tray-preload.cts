const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("tomiaTray", {
  getState: () => ipcRenderer.invoke("tray:state"),
  openConnection: (id: string) => ipcRenderer.invoke("tray:open-connection", id),
  openManager: () => ipcRenderer.invoke("tray:open-manager"),
  restartLocal: () => ipcRenderer.invoke("tray:restart-local"),
  checkForUpdates: () => ipcRenderer.invoke("tray:check-updates"),
  installUpdate: () => ipcRenderer.invoke("tray:install-update"),
  copyLocalUrl: () => ipcRenderer.invoke("tray:copy-local-url"),
  openExternal: (url: string) => ipcRenderer.invoke("tray:open-external", url),
  resize: (height: number) => ipcRenderer.invoke("tray:resize", height),
  hide: () => ipcRenderer.invoke("tray:hide"),
  quit: () => ipcRenderer.invoke("tray:quit"),
  onStateChanged: (handler: (state: unknown) => void) => {
    const listener = (_event: object, state: unknown) => handler(state);
    ipcRenderer.on("tray:state-changed", listener);
    return () => ipcRenderer.removeListener("tray:state-changed", listener);
  },
});
