#!/bin/sh
# Puts on this machine what its screen is made of (desktop.ts): an X display that serves VNC, a window manager, a task
# bar, Chrome, the programs of a usual desktop, the encoder that shows the screen as video (video.c), and fonts for every
# script and emoji. Run again, it brings them up to date.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
video=${1:-$here/video.c}

# The bot may use apt while this runs. Lists and downloads of its own keep the two apart, and each waits while the other
# installs.
own=/var/cache/bucky-screen
sudo -n mkdir -p "$own/lists/partial" "$own/archives/partial"
echo 'DPkg::Lock::Timeout "300";' | sudo -n tee /etc/apt/apt.conf.d/90bucky-wait >/dev/null
apt() {
  sudo -n env DEBIAN_FRONTEND=noninteractive apt-get -qq -o Acquire::Retries=3 \
    -o Dir::State::lists="$own/lists" -o Dir::Cache="$own" "$@"
}

# Chrome's own package takes the source file over.
if ! command -v google-chrome-stable >/dev/null; then
  key=/etc/apt/keyrings/google-chrome.asc
  sudo -n install -d -m 755 /etc/apt/keyrings
  curl -fsSL --retry 3 https://dl.google.com/linux/linux_signing_key.pub | sudo -n tee "$key" >/dev/null
  echo "deb [arch=amd64 signed-by=$key] https://dl.google.com/linux/chrome/deb/ stable main" |
    sudo -n tee /etc/apt/sources.list.d/google-chrome.list >/dev/null
fi

# An install that a stopped machine cut off is finished first.
sudo -n env DEBIAN_FRONTEND=noninteractive dpkg --configure -a
apt update
apt install -y --no-install-recommends \
  tigervnc-standalone-server openbox tint2 xsettingsd dbus-daemon x11-xserver-utils xauth xclip xdotool scrot nftables procps \
  thunar tumbler mousepad xfce4-terminal ristretto rofi adwaita-icon-theme \
  gcc libc6-dev libx264-dev libyuv-dev libx11-dev libxext-dev libxdamage-dev libxfixes-dev \
  fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji fonts-liberation google-chrome-stable

sudo -n rm -rf "$own"

# The window manager's packages bring fonts made for printers, which pages would ask for by the name Helvetica and which
# lose the tops of their letters on a screen. Colored edges on letters do not survive video.
sudo -n tee /etc/fonts/conf.d/45-bucky.conf >/dev/null <<'FONTS'
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <selectfont><rejectfont><glob>/usr/share/fonts/*/urw-base35/*</glob><glob>/usr/share/fonts/X11/Type1/*</glob></rejectfont></selectfont>
  <match target="pattern"><edit name="rgba" mode="assign" binding="strong"><const>none</const></edit></match>
</fontconfig>
FONTS

encoder=$(mktemp)
cc -O2 -fopenmp -o "$encoder" "$video" -lx264 -lyuv -lX11 -lXext -lXdamage -lXfixes
sudo -n install -D -m 755 "$encoder" /usr/local/lib/bucky/screen-video
rm -f "$encoder"

# The owner's passwords and cards stay out of the bot's browser. This reaches every Chrome here, also a headless one of
# the bot's own, which never ends when told to open its last pages again.
sudo -n install -d -m 755 /etc/opt/chrome/policies/managed
sudo -n tee /etc/opt/chrome/policies/managed/bucky.json >/dev/null <<'POLICY'
{
  "AutofillAddressEnabled": false,
  "AutofillCreditCardEnabled": false,
  "BackgroundModeEnabled": false,
  "BrowserSignin": 0,
  "DefaultBrowserSettingEnabled": false,
  "MetricsReportingEnabled": false,
  "PasswordLeakDetectionEnabled": false,
  "PasswordManagerEnabled": false,
  "PromotionsEnabled": false,
  "TranslateEnabled": false
}
POLICY

sudo -n install -d -m 755 /var/lib/bucky
cat "$here/install.sh" "$video" | sha256sum | cut -d ' ' -f 1 | sudo -n tee /var/lib/bucky/screen >/dev/null
