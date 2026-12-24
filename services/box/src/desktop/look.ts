// How the desktop looks: the settings of its window manager, its task bar and its programs, as each reads them. A device
// with a dense screen gets twice the pixels, and all of them draw at twice the size then.
import type { ScreenSize } from "../../../chat/src/wire.ts";

export const BACKGROUND = "#ecece8";

/** On a screen as narrow as a phone's, every window fills it. */
export const narrow = ({ width }: ScreenSize) => width < 700;

/** What has the window manager fill the screen with every window, and give them their sizes back. */
export const FILL = "ctrl+alt+shift+F12";
export const RESTORE = "ctrl+alt+shift+F11";

/** The browser fills the screen and draws its own title bar. Other programs open as windows beside each other. */
export const windowManager = (theme: string, size: ScreenSize) => `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <focus><focusNew>yes</focusNew></focus>
  <placement><policy>Smart</policy><center>yes</center></placement>
  <theme>
    <name>${theme}</name>
    <titleLayout>NLIMC</titleLayout>
    <keepBorder>no</keepBorder>
    <font place="ActiveWindow"><name>sans-serif</name><size>${9 * size.scale}</size><weight>bold</weight></font>
    <font place="InactiveWindow"><name>sans-serif</name><size>${9 * size.scale}</size></font>
  </theme>
  <desktops><number>1</number><popupTime>0</popupTime></desktops>
  <keyboard>
    <keybind key="A-Tab"><action name="NextWindow"><finalactions><action name="Focus"/><action name="Raise"/></finalactions></action></keybind>
    <keybind key="A-F4"><action name="Close"/></keybind>
    <keybind key="C-A-S-F12"><action name="ForEach"><then><action name="MaximizeFull"/></then></action></keybind>
    <keybind key="C-A-S-F11"><action name="ForEach"><query><class>Google-chrome</class></query><else><action name="UnmaximizeFull"/></else></action></keybind>
  </keyboard>
  <mouse>
    <context name="Titlebar">
      <mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind>
      <mousebind button="Left" action="Drag"><action name="Move"/></mousebind>
      <mousebind button="Left" action="DoubleClick"><action name="ToggleMaximize"/></mousebind>
    </context>
    <context name="Bottom BLCorner BRCorner Left Right Top TLCorner TRCorner">
      <mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind>
      <mousebind button="Left" action="Drag"><action name="Resize"/></mousebind>
    </context>
    <context name="Client"><mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind></context>
    <context name="Iconify"><mousebind button="Left" action="Click"><action name="Iconify"/></mousebind></context>
    <context name="Maximize"><mousebind button="Left" action="Click"><action name="ToggleMaximize"/></mousebind></context>
    <context name="Close"><mousebind button="Left" action="Click"><action name="Close"/></mousebind></context>
  </mouse>
  <applications><application ${narrow(size) ? 'type="normal"' : 'class="Google-chrome" type="normal"'}><maximized>yes</maximized></application></applications>
</openbox_config>
`;

export const theme = (scale: number) => `border.width: ${scale}
padding.width: ${10 * scale}
padding.height: ${6 * scale}
window.handle.width: ${4 * scale}
window.client.padding.width: 0
window.client.padding.height: 0
window.active.border.color: #cfcfcb
window.inactive.border.color: #dcdcd9
window.*.title.bg: flat solid
window.*.title.bg.color: #f7f7f5
window.*.handle.bg: flat solid
window.*.handle.bg.color: #f7f7f5
window.*.grip.bg: flat solid
window.*.grip.bg.color: #f7f7f5
window.active.title.separator.color: #e6e6e3
window.inactive.title.separator.color: #e6e6e3
window.*.label.bg: parentrelative
window.active.label.text.color: #1f1f1f
window.inactive.label.text.color: #8a8a86
window.label.text.justify: left
window.*.button.*.bg: parentrelative
window.active.button.*.image.color: #5c5c58
window.active.button.hover.image.color: #1f1f1f
window.inactive.button.*.image.color: #a5a5a0
osd.bg: flat solid
osd.bg.color: #ffffff
osd.border.width: ${scale}
osd.border.color: #dcdcd9
osd.label.text.color: #1f1f1f
`;

const BUTTON = 10;

/** The buttons of a window, each drawn with a line as thick as the scale. */
const BUTTONS: Record<string, (x: number, y: number, side: number, line: number) => boolean> = {
  close: (x, y, side, line) => Math.abs(x - y) < line || Math.abs(side - 1 - x - y) < line,
  max: (x, y, side, line) => frame(x, y, side, line),
  max_toggled: (x, y, side, line) => {
    const [behind, size] = [2 * line, side - 2 * line];
    return frame(x, y - behind, size, line) || (frame(x - behind, y, size, line) && (x >= size || y < behind));
  },
  iconify: (_x, y, side, line) => y >= side - 2 * line && y < side - line,
};

const frame = (x: number, y: number, side: number, line: number) =>
  Math.min(x, y) >= 0 && Math.max(x, y) < side && (Math.min(x, y) < line || Math.max(x, y) >= side - line);

/** The buttons' pictures, in the format the window manager reads: a bit for each pixel. */
export function buttons(scale: number): { name: string; picture: string }[] {
  const side = BUTTON * scale;
  return Object.entries(BUTTONS).map(([name, on]) => {
    const bytes: string[] = [];
    for (let y = 0; y < side; y++) {
      for (let from = 0; from < side; from += 8) {
        let byte = 0;
        for (let bit = 0; bit < 8 && from + bit < side; bit++) if (on(from + bit, y, side, scale)) byte |= 1 << bit;
        bytes.push(`0x${byte.toString(16).padStart(2, "0")}`);
      }
    }
    return { name: `${name}.xbm`, picture: `#define ${name}_width ${side}\n#define ${name}_height ${side}\nstatic unsigned char ${name}_bits[] = {\n${bytes.join(", ")} };\n` };
  });
}

/** What programs made with GTK, and Chrome, take from the desktop. They follow a change while they run. */
export const programs = (scale: number) => `Gdk/WindowScalingFactor ${scale}
Gdk/UnscaledDPI ${96 * 1024}
Xft/DPI ${96 * 1024 * scale}
Xft/Antialias 1
Xft/Hinting 1
Xft/HintStyle "hintslight"
Xft/RGBA "none"
Net/ThemeName "Adwaita"
Net/IconThemeName "Adwaita"
Net/EnableEventSounds 0
Gtk/FontName "sans-serif 10"
Gtk/CursorThemeSize 24
Gtk/DecorationLayout ":minimize,maximize,close"
`;

/** A program as the task bar, the list of all programs and the opening of a file know it. An entry takes the place of the
 * one with its id that the program brought. */
interface Program {
  id: string;
  name: string;
  icon: string;
  command: string;
  opens?: string[];
}

const ICONS = "/usr/share/icons/Adwaita";
export const BROWSER = "google-chrome";
const LIST = "bucky-programs";

/** On the task bar beside the browser, in this order. */
export const ON_BAR = ["thunar", "org.xfce.mousepad", "xfce4-terminal", LIST];

/** `list` is the look of the list of all programs. */
const programsFor = (browser: string, list: string): Program[] => [
  { id: BROWSER, name: "Google Chrome", icon: "/opt/google/chrome/product_logo_256.png", command: `${browser} %U`,
    opens: ["text/html", "application/xhtml+xml", "application/pdf", "x-scheme-handler/http", "x-scheme-handler/https"] },
  { id: "thunar", name: "Files", icon: `${ICONS}/scalable/places/folder.svg`, command: "thunar %U", opens: ["inode/directory"] },
  { id: "org.xfce.mousepad", name: "Text Editor", icon: "org.xfce.mousepad", command: "mousepad %U", opens: ["text/plain", "text/markdown", "text/csv", "application/json"] },
  { id: "org.xfce.ristretto", name: "Image Viewer", icon: "org.xfce.ristretto", command: "ristretto %U",
    opens: ["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml", "image/bmp"] },
  { id: "xfce4-terminal", name: "Terminal", icon: "org.xfce.terminal", command: "xfce4-terminal" },
  { id: LIST, name: "All Programs", icon: `${ICONS}/symbolic/actions/view-app-grid-symbolic.svg`, command: `rofi -show drun -theme ${list}` },
];

/** Each loads a program and shows nothing. */
export const LOADS = [["xclip", "-version"], ["thunar", "--version"], ["mousepad", "--version"], ["xfce4-terminal", "--version"], ["rofi", "-version"], ["ristretto", "--version"]] as const;

/** What came along with the desktop and is of no use to anyone on it. */
const HIDDEN = ["tint2", "tint2conf", "rofi", "rofi-theme-selector", "ksh93", "thunar-settings", "thunar-bulk-rename"];

const entry = (lines: Record<string, string>) => `[Desktop Entry]\nType=Application\n${Object.entries(lines).map(([key, value]) => `${key}=${value}\n`).join("")}`;

/** The programs' entries, by id. */
export const entries = (browser: string, list: string): Record<string, string> => Object.fromEntries([
  ...programsFor(browser, list).map(({ id, name, icon, command, opens }) =>
    [id, entry({ Name: name, Icon: icon, Exec: command, ...(opens ? { MimeType: `${opens.join(";")};` } : {}), ...(id === LIST ? { NoDisplay: "true" } : {}) })]),
  ...HIDDEN.map((id) => [id, entry({ Name: id, Exec: id, NoDisplay: "true" })]),
]);

/** Which program opens what. */
export const openers = () =>
  `[Default Applications]\n${programsFor("", "").flatMap(({ id, opens = [] }) => opens.map((kind) => `${kind}=${id}.desktop\n`)).join("")}`;

/** The list of all programs, which closes by itself: while it is open, no other program gets a key or a click. */
export function programList({ width, scale }: ScreenSize): string {
  const px = (...sizes: number[]) => sizes.map((size) => `${size * scale}px`).join(" ");
  const columns = width < 600 ? 3 : 4;
  return `configuration {
  modes: "drun";
  show-icons: true;
  drun-display-format: "{name}";
  hover-select: true;
  me-select-entry: "";
  me-accept-entry: "MousePrimary";
  timeout {
    delay: 60;
    action: "kb-cancel";
  }
}
* { font: "sans-serif ${10 * scale}"; background-color: transparent; text-color: #1f1f1f; }
window { width: ${px(140 * columns)}; background-color: #ffffff; border: ${px(1)}; border-color: #dcdcd9; border-radius: ${px(12)}; padding: ${px(16)}; transparency: "screenshot"; }
mainbox { spacing: ${px(14)}; children: [ inputbar, listview ]; }
inputbar { background-color: #f2f2ef; border-radius: ${px(8)}; padding: ${px(9, 12)}; children: [ entry ]; }
entry { placeholder: "Search programs"; placeholder-color: #8a8a86; cursor: text; }
listview { columns: ${columns}; lines: ${columns === 3 ? 3 : 2}; flow: horizontal; scrollbar: false; spacing: ${px(4)}; cycle: false; fixed-height: false; }
element { orientation: vertical; padding: ${px(14, 6)}; spacing: ${px(8)}; border-radius: ${px(8)}; cursor: pointer; }
element selected { background-color: #ebebe7; }
element-icon { size: ${px(40)}; horizontal-align: 0.5; cursor: inherit; }
element-text { horizontal-align: 0.5; cursor: inherit; }
`;
}

/** The bus that programs find each other on. It listens at `path` and ends with the window manager. */
export const bus = (path: string) => `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=${path}</listen>
  <auth>EXTERNAL</auth>
  <standard_session_servicedirs/>
  <policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy>
</busconfig>
`;

/** Its backgrounds, by the number they are named with: 1 the bar, 2 a window's button, 3 that of the one in front. */
export function taskBar(items: string[], { scale }: ScreenSize): string {
  const px = (...sizes: number[]) => sizes.map((size) => size * scale).join(" ");
  const font = `sans-serif ${9 * scale}`;
  return `rounded = 0
border_width = ${px(1)}
border_sides = T
background_color = #ffffff 100
border_color = #e4e4e1 100

rounded = ${px(7)}
border_width = 0
background_color = #ffffff 0
border_color = #ffffff 0
background_color_hover = #f2f2ef 100

rounded = ${px(7)}
border_width = 0
background_color = #ebebe7 100
border_color = #ebebe7 0

mouse_effects = 1
panel_items = LTC
panel_size = 100% ${px(40)}
panel_position = bottom center horizontal
panel_background_id = 1
panel_padding = ${px(8, 5, 6)}
wm_menu = 0
strut_policy = follow_size
panel_window_name = taskbar

launcher_padding = ${px(0, 2, 6)}
launcher_icon_size = ${px(24)}
launcher_tooltip = 1
${items.map((item) => `launcher_item_app = ${item}`).join("\n")}

taskbar_mode = single_desktop
taskbar_padding = ${px(0, 0, 4)}
taskbar_name = 0

task_text = 1
task_icon = 1
task_centered = 0
task_maximum_size = ${px(200, 30)}
task_padding = ${px(9, 4, 8)}
task_font = ${font}
task_font_color = #55554f 100
task_active_font_color = #1f1f1f 100
task_background_id = 2
task_active_background_id = 3
task_iconified_background_id = 2
task_urgent_background_id = 3
urgent_nb_of_blink = 0
mouse_left = toggle_iconify
mouse_middle = none
mouse_right = close

time1_format = %H:%M
time1_font = ${font}
clock_font_color = #55554f 100
clock_padding = ${px(8)} 0

tooltip_show_timeout = 0.4
tooltip_padding = ${px(8, 5)}
tooltip_background_id = 1
tooltip_font = ${font}
tooltip_font_color = #1f1f1f 100
`;
}
