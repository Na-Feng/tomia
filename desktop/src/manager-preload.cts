const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("tomiaManager", {
  list: () => ipcRenderer.invoke("manager:list"),
  save: (input: unknown) => ipcRenderer.invoke("manager:save", input),
  remove: (id: string) => ipcRenderer.invoke("manager:remove", id),
  test: (input: unknown) => ipcRenderer.invoke("manager:test", input),
  pairLan: (input: unknown) => ipcRenderer.invoke("manager:pair-lan", input),
  scanLan: () => ipcRenderer.invoke("manager:scan-lan"),
  open: (id: string, newWindow = false) => ipcRenderer.invoke("manager:open", id, newWindow),
  disconnect: (id: string) => ipcRenderer.invoke("manager:disconnect", id),
  restartLocal: () => ipcRenderer.invoke("manager:restart-local"),
  onStatesChanged: (handler: (summaries: unknown) => void) => {
    const listener = (_event: object, summaries: unknown) => handler(summaries);
    ipcRenderer.on("manager:states-changed", listener);
    return () => ipcRenderer.removeListener("manager:states-changed", listener);
  },
});
