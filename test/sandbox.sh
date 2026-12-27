#!/bin/sh
# Run the browser test without internet, home folder or secrets. Needs bubblewrap, and CHROME = chrome binary.
set -eu
cd "$(dirname "$0")/.."
chrome=$(readlink -f "$CHROME")
mkdir -p dist/shots
exec bwrap --unshare-all --die-with-parent --clearenv --setenv PATH /usr/bin --setenv HOME /tmp --setenv CHROME "/chrome/$(basename "$chrome")" \
  --setenv TZ Europe/Amsterdam --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc/fonts /etc/fonts --proc /proc --dev /dev --tmpfs /tmp --ro-bind "$(dirname "$chrome")" /chrome \
  --ro-bind . /work --bind dist/shots /shots --chdir /work node test/panel.mjs /shots
