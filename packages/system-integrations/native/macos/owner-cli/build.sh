#!/bin/sh
set -eu
here=$(dirname "$0")
ipc="$here/../key-agent/Sources/KeyAgentIPC"
exec /usr/bin/xcrun clang -O2 -fblocks -I "$ipc/include" "$here/client.m" "$ipc/client.c" "$ipc/paths.c" \
  -framework Foundation -framework Security -framework CoreFoundation -o "$1"
