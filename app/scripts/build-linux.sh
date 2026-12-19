#!/usr/bin/env bash
# Builds the Linux bundles (AppImage, deb, rpm) with working audio.
#
# WebKitGTK plays sound (app sounds, the music player) through GStreamer.
# The AppImage points GStreamer at its own plugin folder only, so the plugins
# must be bundled (bundle.linux.appimage.bundleMediaFramework). Left to guess,
# the bundler takes /usr/lib/gstreamer-1.0, which on Fedora holds the 32-bit
# plugins, and copies every plugin there. This script hands it the 64-bit
# folder, cut down to the plugins audio playback needs.
#
# Needs patchelf (Fedora: sudo dnf install patchelf).
# Usage: scripts/build-linux.sh [extra tauri build args]
set -euo pipefail
cd "$(dirname "$0")/.."

command -v patchelf >/dev/null || { echo "patchelf is needed to bundle GStreamer (Fedora: sudo dnf install patchelf)" >&2; exit 1; }
command -v cargo >/dev/null || export PATH="$HOME/.cargo/bin:$PATH"

arch=$(uname -m)
src=""
for d in "/usr/lib64/gstreamer-1.0" "/usr/lib/$arch-linux-gnu/gstreamer-1.0" "/usr/lib/gstreamer-1.0"; do
  if [ -f "$d/libgstcoreelements.so" ] && file -L "$d/libgstcoreelements.so" | grep -q "64-bit"; then src=$d; break; fi
done
[ -n "$src" ] || { echo "no 64-bit GStreamer plugin folder found" >&2; exit 1; }
helpers=""
for d in "/usr/libexec/gstreamer-1.0" "/usr/lib/$arch-linux-gnu/gstreamer1.0/gstreamer-1.0"; do
  [ -x "$d/gst-plugin-scanner" ] && { helpers=$d; break; }
done
[ -n "$helpers" ] || { echo "gst-plugin-scanner not found" >&2; exit 1; }

# Output, mixing and conversion; containers and decoders for sound packs and
# the music player (wav, ogg/vorbis, opus, flac, mp3, m4a/aac); audiofx has
# scaletempo and debugutilsbad fakevideosink, which WebKit's media player uses.
plugins=(
  coreelements app playback typefindfunctions autodetect volume
  audioconvert audioresample audiomixer audiorate interleave audioparsers
  pulseaudio pipewire alsa
  wavparse ogg vorbis opus opusparse flac mpg123 isomp4 matroska fdkaac
  id3demux apetag icydemux gio
  audiofx debugutilsbad
)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir "$stage/plugins"
for p in "${plugins[@]}"; do
  f="$src/libgst$p.so"
  if [ -f "$f" ]; then ln -s "$f" "$stage/plugins/"; else echo "note: GStreamer plugin $p not installed, skipped" >&2; fi
done

GSTREAMER_PLUGINS_DIR="$stage/plugins" GSTREAMER_HELPERS_DIR="$helpers" npx tauri build "$@"
