// How the desktop looks: the window manager's and the task bar's settings, as each program reads them.

export const BACKGROUND = "#ecece8";

/** Every window fills the screen, which is small and, on a phone, narrow. Chrome draws its own title bar. */
export const windowManager = (theme: string) => `<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <focus><focusNew>yes</focusNew></focus>
  <theme>
    <name>${theme}</name>
    <titleLayout>NLIMC</titleLayout>
    <keepBorder>no</keepBorder>
    <font place="ActiveWindow"><name>sans-serif</name><size>9</size><weight>bold</weight></font>
    <font place="InactiveWindow"><name>sans-serif</name><size>9</size></font>
  </theme>
  <desktops><number>1</number><popupTime>0</popupTime></desktops>
  <keyboard>
    <keybind key="A-Tab"><action name="NextWindow"><finalactions><action name="Focus"/><action name="Raise"/></finalactions></action></keybind>
    <keybind key="A-F4"><action name="Close"/></keybind>
  </keyboard>
  <mouse>
    <context name="Titlebar">
      <mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind>
      <mousebind button="Left" action="Drag"><action name="Move"/></mousebind>
      <mousebind button="Left" action="DoubleClick"><action name="ToggleMaximize"/></mousebind>
    </context>
    <context name="Client"><mousebind button="Left" action="Press"><action name="Focus"/><action name="Raise"/></mousebind></context>
    <context name="Iconify"><mousebind button="Left" action="Click"><action name="Iconify"/></mousebind></context>
    <context name="Maximize"><mousebind button="Left" action="Click"><action name="ToggleMaximize"/></mousebind></context>
    <context name="Close"><mousebind button="Left" action="Click"><action name="Close"/></mousebind></context>
  </mouse>
  <applications><application type="normal"><maximized>yes</maximized></application></applications>
</openbox_config>
`;

export const THEME = `border.width: 1
padding.width: 10
padding.height: 6
window.handle.width: 0
window.client.padding.width: 0
window.client.padding.height: 0
window.active.border.color: #dcdcd9
window.inactive.border.color: #e6e6e3
window.*.title.bg: flat solid
window.*.title.bg.color: #f7f7f5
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
osd.border.width: 1
osd.border.color: #dcdcd9
osd.label.text.color: #1f1f1f
`;

export const launcher = (command: string) => `[Desktop Entry]
Type=Application
Name=Browser
Icon=/opt/google/chrome/product_logo_64.png
Exec=${command}
`;

/** Its backgrounds, by the number they are named with: 1 the bar, 2 a window's button, 3 that of the one in front. */
export const taskBar = (browser: string) => `rounded = 0
border_width = 1
border_sides = T
background_color = #ffffff 100
border_color = #e4e4e1 100

rounded = 7
border_width = 0
background_color = #ffffff 0
border_color = #ffffff 0
background_color_hover = #f2f2ef 100

rounded = 7
border_width = 0
background_color = #ebebe7 100
border_color = #ebebe7 0

panel_items = LTC
panel_size = 100% 40
panel_position = bottom center horizontal
panel_background_id = 1
panel_padding = 8 5 6
wm_menu = 0
strut_policy = follow_size
panel_window_name = taskbar

launcher_padding = 0 2 4
launcher_icon_size = 24
launcher_tooltip = 1
launcher_item_app = ${browser}

taskbar_mode = single_desktop
taskbar_padding = 0 0 4
taskbar_name = 0

task_text = 1
task_icon = 1
task_centered = 0
task_maximum_size = 200 30
task_padding = 9 4 8
task_font = sans-serif 9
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
time1_font = sans-serif 9
clock_font_color = #55554f 100
clock_padding = 8 0

tooltip_show_timeout = 0.4
tooltip_padding = 8 5
tooltip_background_id = 1
tooltip_font = sans-serif 9
tooltip_font_color = #1f1f1f 100
`;
