#!/bin/sh
# Puts on this machine what its screen is made of (desktop.ts): an X display that serves VNC, a window manager, a task
# bar, Chrome, and fonts for Chinese, Japanese, Korean and emoji. Run again, it brings Chrome up to date.
set -eu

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
  tigervnc-standalone-server openbox tint2 x11-xserver-utils xauth xclip xdotool scrot nftables \
  fonts-noto-cjk fonts-noto-color-emoji fonts-liberation google-chrome-stable

sudo -n rm -rf "$own"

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
