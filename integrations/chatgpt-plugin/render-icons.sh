#!/bin/sh
# Re-render the plugin icons from the official mark (docs/logo.svg). Needs rsvg-convert (librsvg).
set -e
cd "$(dirname "$0")"
rsvg-convert -w 256 -h 256 ../../docs/logo.svg -o assets/icon.png
rsvg-convert -w 64 -h 64 ../../docs/logo.svg -o assets/composer-icon.png
# The "Add custom MCP server" dialog wants a PNG under 10 KB.
rsvg-convert -w 256 -h 256 ../../docs/logo.svg -o assets/icon-dialog.png
command -v pngquant >/dev/null && pngquant --force --ext .png 64 assets/icon-dialog.png || true
ls -l assets/*.png
