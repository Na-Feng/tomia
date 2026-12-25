const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("tomiaWorkspace", {
  getState: () => ipcRenderer.invoke("workspace:state"),
  select: (id: number) => ipcRenderer.invoke("workspace:select", id),
  close: (id: number) => ipcRenderer.invoke("workspace:close", id),
  menu: (id: number) => ipcRenderer.invoke("workspace:menu", id),
  cycle: (step: number) => ipcRenderer.invoke("workspace:cycle", step),
  manager: () => ipcRenderer.invoke("workspace:manager"),
  onState: (handler: (state: unknown) => void) => {
    const listener = (_event: object, state: unknown) => handler(state);
    ipcRenderer.on("workspace:state-changed", listener);
    return () => ipcRenderer.removeListener("workspace:state-changed", listener);
  },
});
