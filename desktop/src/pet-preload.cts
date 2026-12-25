const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("tomiaPet", {
  getState: () => ipcRenderer.invoke("pet:state"),
  focusTarget: (threadId?: string, sourceId?: number) => ipcRenderer.invoke("pet:focus-target", threadId, sourceId),
  moveBy: (dx: number, dy: number) => ipcRenderer.send("pet:move-by", dx, dy),
  dragEnd: () => ipcRenderer.send("pet:drag-end"),
  openContextMenu: () => ipcRenderer.send("pet:context-menu"),
  onStateChanged: (handler: (state: unknown) => void) => {
    const listener = (_event: object, state: unknown) => handler(state);
    ipcRenderer.on("pet:state-changed", listener);
    return () => ipcRenderer.removeListener("pet:state-changed", listener);
  },
  onLookAngleChanged: (handler: (angleIndex: number | null) => void) => {
    const listener = (_event: object, angleIndex: number | null) => handler(angleIndex);
    ipcRenderer.on("pet:look-angle", listener);
    return () => ipcRenderer.removeListener("pet:look-angle", listener);
  },
});
