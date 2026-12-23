import { join } from "node:path";
import { Menu, type MenuItemConstructorOptions, Tray, app, nativeImage } from "electron";
import type { MacState } from "../../../services/chat/src/macapp.ts";

const RESTING = { offline: "This Mac is offline", metered: "Paused on a metered connection" };

export interface MenuParts {
  state(): MacState;
  show(path?: string): void;
  lendNetwork(on: boolean): void;
  openAtLogin(on: boolean): void;
}

export function applicationMenu({ show }: Pick<MenuParts, "show">): Menu {
  return Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { label: "Settings…", accelerator: "Cmd+,", click: () => show("/settings") },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    { role: "fileMenu" },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        ...(app.isPackaged ? [] : [{ role: "toggleDevTools" } as const]),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ]);
}

/** The app's place in the menu bar: it says that Bucky runs, what the bots may use of this Mac, and stops it. */
export function menuBarItem(parts: MenuParts): Tray {
  const image = nativeImage.createFromPath(join(__dirname, "menubarTemplate.png"));
  image.setTemplateImage(true);
  const tray = new Tray(image);
  tray.setToolTip(app.name);
  const open = () => tray.popUpContextMenu(Menu.buildFromTemplate(items(parts)));
  tray.on("click", open);
  tray.on("right-click", open);
  return tray;
}

function items({ state, show, lendNetwork, openAtLogin }: MenuParts): MenuItemConstructorOptions[] {
  const { lends, resting, today, opensAtLogin } = state();
  const lending = lends.includes("network");
  return [
    { label: `Open ${app.name}`, click: () => show() },
    { type: "separator" },
    { label: "Let Bots Use This Mac’s Connection", type: "checkbox", checked: lending, click: () => lendNetwork(!lending) },
    ...(lending ? [{ label: resting ? RESTING[resting] : `${megabytes(today.bytes)} used today`, enabled: false }] : []),
    { type: "separator" },
    { label: "Open at Login", type: "checkbox", checked: opensAtLogin, click: () => openAtLogin(!opensAtLogin) },
    { type: "separator" },
    { role: "quit" },
  ];
}

function megabytes(bytes: number): string {
  const mb = bytes / 1e6;
  return mb === 0 ? "Nothing" : mb < 1 ? "Less than 1 MB" : mb < 1000 ? `${Math.round(mb)} MB` : `${(mb / 1000).toFixed(1)} GB`;
}
