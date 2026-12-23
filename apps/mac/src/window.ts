import { join } from "node:path";
import { BrowserWindow, Menu, type MenuItemConstructorOptions, type Rectangle, type WebContents, clipboard, screen, shell } from "electron";

/** As tall as the page's own headers, which stand in for a title bar. */
const TITLE_BAR = 40;
const LIGHTS = { x: 14, y: 13 };
const SIZE = { width: 1320, height: 860 };
const SMALLEST = { width: 420, height: 480 };
/** Chromium's word for a page left for another before it came. */
const ABORTED = -3;

export interface WindowParts {
  origin: string;
  version: string;
  /** Where the window was the last time. */
  place: Rectangle | null;
  placed(place: Rectangle): void;
}

/** The app's window, which shows the web client. Closed, it only hides, for the bots may still need this computer. */
export class MainWindow {
  private readonly parts: WindowParts;
  private window: BrowserWindow | null = null;
  private lost = false;
  leaving = false;

  constructor(parts: WindowParts) {
    this.parts = parts;
  }

  /** Shows the window, at a path of the page if one is given. */
  show(path?: string): void {
    const { window } = this;
    if (!window) return void this.create(path ?? "/").once("ready-to-show", () => this.window?.show());
    if (window.isMinimized()) window.restore();
    window.show();
    if (!path) return;
    if (this.lost || window.webContents.isLoadingMainFrame()) void window.loadURL(this.parts.origin + path).catch(() => {});
    else this.tell("open", path);
  }

  tell(channel: string, told: unknown): void {
    if (this.window && this.isOurs(this.window.webContents.getURL())) this.window.webContents.send(channel, told);
  }

  /** Loads the page once more if it could not be reached, now that the network changed. */
  retry(): void {
    if (this.lost) void this.window?.loadURL(this.parts.origin).catch(() => {});
  }

  isOurs(url: string): boolean {
    return URL.canParse(url) && new URL(url).origin === this.parts.origin;
  }

  private create(path: string): BrowserWindow {
    const { origin, version, placed } = this.parts;
    const window = new BrowserWindow({
      ...this.place(),
      minWidth: SMALLEST.width,
      minHeight: SMALLEST.height,
      title: "Bucky",
      show: false,
      backgroundColor: "#ffffff",
      titleBarStyle: "hidden",
      titleBarOverlay: { height: TITLE_BAR },
      trafficLightPosition: LIGHTS,
      webPreferences: { preload: join(__dirname, "preload.cjs"), additionalArguments: [`--bucky-origin=${origin}`, `--bucky-version=${version}`] },
    });
    this.window = window;
    const keep = () => placed(window.getNormalBounds());
    window.on("resized", keep);
    window.on("moved", keep);
    window.on("closed", () => (this.window = null));
    window.on("close", (event) => {
      if (this.leaving) return;
      event.preventDefault();
      if (!window.isFullScreen()) return window.hide();
      window.once("leave-full-screen", () => window.hide());
      window.setFullScreen(false);
    });
    this.watch(window, window.webContents);
    void window.loadURL(origin + path).catch(() => {});
    return window;
  }

  private watch(window: BrowserWindow, contents: WebContents): void {
    contents.setWindowOpenHandler(({ url }) => {
      if (this.isOurs(url)) return { action: "allow", overrideBrowserWindowOptions: { titleBarStyle: "default", titleBarOverlay: false, webPreferences: {} } };
      openOutside(url);
      return { action: "deny" };
    });
    const leave = (event: { preventDefault(): void; url: string; isMainFrame: boolean }) => {
      if (!event.isMainFrame || this.isOurs(event.url)) return;
      event.preventDefault();
      openOutside(event.url);
    };
    contents.on("will-navigate", leave);
    contents.on("will-redirect", leave);
    contents.on("did-start-navigation", ({ isMainFrame, url }) => {
      if (isMainFrame && this.isOurs(url)) this.lost = false;
    });
    contents.on("did-fail-load", (_event, code, _words, url, isMainFrame) => {
      if (!isMainFrame || code === ABORTED || !this.isOurs(url)) return;
      this.lost = true;
      void window.loadFile(join(__dirname, "lost.html"), { query: { page: url } });
    });
    contents.on("render-process-gone", (_event, { reason }) => reason !== "clean-exit" && contents.reload());
    contents.on("context-menu", (_event, asked) => {
      const items = contextMenu(contents, asked);
      if (items.length > 0) Menu.buildFromTemplate(items).popup({ window });
    });
  }

  private place(): Partial<Rectangle> {
    const { place } = this.parts;
    const area = (place ? screen.getDisplayMatching(place) : screen.getPrimaryDisplay()).workArea;
    const seen = place && place.x < area.x + area.width - 100 && place.x + place.width > area.x + 100 && place.y >= area.y && place.y < area.y + area.height - 100;
    return seen ? place : { width: Math.min(SIZE.width, area.width), height: Math.min(SIZE.height, area.height) };
  }
}

function openOutside(url: string): void {
  if (URL.canParse(url) && ["http:", "https:", "mailto:"].includes(new URL(url).protocol)) void shell.openExternal(url);
}

function contextMenu(contents: WebContents, { editFlags, isEditable, selectionText, linkURL, mediaType, srcURL, misspelledWord, dictionarySuggestions, x, y }: Electron.ContextMenuParams): MenuItemConstructorOptions[] {
  const parts: MenuItemConstructorOptions[][] = [
    misspelledWord
      ? [
          ...dictionarySuggestions.map((word) => ({ label: word, click: () => contents.replaceMisspelling(word) })),
          { label: "Add to Dictionary", click: () => contents.session.addWordToSpellCheckerDictionary(misspelledWord) },
        ]
      : [],
    linkURL ? [{ label: "Copy Link", click: () => clipboard.writeText(linkURL) }] : [],
    mediaType === "image"
      ? [
          { label: "Copy Image", click: () => contents.copyImageAt(x, y) },
          { label: "Save Image…", click: () => contents.downloadURL(srcURL) },
        ]
      : [],
    isEditable
      ? [
          { role: "cut", enabled: editFlags.canCut },
          { role: "copy", enabled: editFlags.canCopy },
          { role: "paste", enabled: editFlags.canPaste },
          { role: "selectAll", enabled: editFlags.canSelectAll },
        ]
      : selectionText.trim()
        ? [{ role: "copy" }]
        : [],
  ];
  return parts.filter((part) => part.length > 0).flatMap((part, i) => (i > 0 ? [{ type: "separator" }, ...part] : part));
}
