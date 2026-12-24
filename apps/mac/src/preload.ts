import { contextBridge, ipcRenderer } from "electron";
import type { MacApp } from "../../../services/chat/src/macapp.ts";

declare const location: { readonly origin: string };

const given = (name: string) => process.argv.find((arg) => arg.startsWith(`--bucky-${name}=`))!.slice(`--bucky-${name}=`.length);

function on<Told>(channel: string, heard: (told: Told) => void): () => void {
  const listener = (_event: unknown, told: Told) => heard(told);
  ipcRenderer.on(channel, listener);
  return () => void ipcRenderer.off(channel, listener);
}

const bucky: MacApp = {
  version: given("version"),
  state: () => ipcRenderer.invoke("state"),
  onState: (heard) => on("state", heard),
  lend: (what, on) => ipcRenderer.invoke("lend", what, on),
  openAtLogin: (on) => ipcRenderer.invoke("open-at-login", on),
  signIn: () => ipcRenderer.invoke("sign-in"),
  onOpen: (heard) => on("open", heard),
  showChrome: (bot) => ipcRenderer.invoke("show-chrome", bot),
};

if (location.origin === given("origin")) contextBridge.exposeInMainWorld("bucky", bucky);
