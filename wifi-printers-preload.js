// Bridge for wifi-printers.html: search the network, add and remove printers.
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("wifiPrinters", {
  list: () => ipcRenderer.invoke("wifi-printers:list"),
  scan: () => ipcRenderer.invoke("wifi-printers:scan"),
  stop: () => ipcRenderer.send("wifi-printers:stop"),
  add: (printer) => ipcRenderer.invoke("wifi-printers:add", printer),
  remove: (id) => ipcRenderer.invoke("wifi-printers:remove", id),
  openDashboard: () => ipcRenderer.send("wifi-printers:dashboard"),
  onFound: (cb) => ipcRenderer.on("wifi-printers:found", (_e, p) => cb(p)),
});
