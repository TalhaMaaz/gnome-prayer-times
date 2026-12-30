#!/usr/bin/env bash
# Install Prayer Times for the current user. No administrator rights needed.
set -euo pipefail
cd "$(dirname "$0")"
UUID="prayer-times@talhamaaz.github.io"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
gnome-extensions pack extension --force --out-dir "$TMP"
gnome-extensions install --force "$TMP/$UUID.shell-extension.zip"
echo "Installed. Log out and back in, then run:"
echo "  gnome-extensions enable $UUID"
