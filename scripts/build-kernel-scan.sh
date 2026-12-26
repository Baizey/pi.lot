#!/bin/bash
# Build artifacts only. Never install a service or load a kernel module.
set -euo pipefail
headers="$(realpath -e "${1:?Supply the target kernel build directory}")"
cd "$(dirname "$0")/.."
out=build/kernel-scan
mkdir -p "$out"
make -j1 W=1 PILOT_EXPERIMENT=0 -C "$headers" M="$PWD/native/kernel" modules
flags=(-std=c17 -O2 -Wall -Wextra -Werror -fstack-protector-strong -D_FORTIFY_SOURCE=2 -Wl,-z,relro,-z,now)
cc "${flags[@]}" -fPIE -pie native/kernel/scan-broker.c -o "$out/pilot-scan-broker"
cc "${flags[@]}" -fPIC -shared native/kernel/scan-client.c \
    -I"${NODE_INCLUDE:-/usr/include/node}" -I"${UV_INCLUDE:-/usr/include}" -o "$out/scan-client.node"
cp native/kernel/pilot_ro.ko "$out/"
