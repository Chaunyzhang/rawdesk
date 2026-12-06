#!/bin/sh
# On macOS, after pnpm build, compile the production signer with only the OS boundary replaced.
set -eu
proof_dir=$(cd "$(dirname "$0")" && pwd)
native_dir="$proof_dir/../../../native/owner"
scratch=$(mktemp -d "${TMPDIR:-/tmp}/rd-s3-native.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
node_headers=$(node -p "require('node:path').resolve(require('node:path').dirname(process.execPath), '../include/node')")
node "$native_dir/embed-review.cjs" "$scratch/review-source.h"
clang++ -std=c++20 -bundle -undefined dynamic_lookup -I "$node_headers" -I "$native_dir" -I "$scratch" \
  "$native_dir/binding.cc" "$proof_dir/os-double.cc" -o "$scratch/rawdesk_owner.node"
node "$proof_dir/check-native.cjs" "$scratch/rawdesk_owner.node"
