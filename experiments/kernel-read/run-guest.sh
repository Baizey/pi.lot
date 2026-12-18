#!/bin/sh
# Disposable, offline test VM only. No installation or host module loading.
set -eu
test "$(id -u)" = 0
test -f /run/pilot-kernel-test
test -x /pilot-guest
test -f /pilot-test/src/runtime/main.mjs
test -d /trees/large
test ! -e /dev/pilot_ro
cd /
for tree in /trees/edit /trees/policy /trees/io /trees/workload /tmp/pilot-outputs; do
    test ! -e "$tree" && test ! -L "$tree" || exit 1
done
loaded=no
cleanup() {
    status=0
    if test "$loaded" = yes; then busybox rmmod pilot_ro || status=1; fi
    busybox rm -rf /trees/edit /trees/policy /trees/io /trees/workload /tmp/pilot-outputs || status=1
    busybox rm -f /run/pilot-kernel-test || status=1
    return "$status"
}
trap cleanup EXIT
# The runtime view is for the private guest's flat, canonical directories.
# Require single-link root-owned files. The privileged FUSE helper stays
# outside the worker runtime's supported files and is tested for denial.
for dir in /usr/bin /usr/lib64 /usr/lib/x86_64-linux-gnu; do
    test -d "$dir" && test ! -L "$dir"
    invalid="$(/usr/bin/find "$dir" \( ! -uid 0 -o -perm /022 -o \( ! -type d ! \( -type f -links 1 \) \) \) -print -quit)"
    test -z "$invalid"
done
runtime_digest() {
    sha256sum /usr/bin/busybox /usr/bin/bash /usr/bin/git /usr/bin/grep /usr/bin/rg \
        /usr/lib64/ld-linux-x86-64.so.2 /usr/lib/x86_64-linux-gnu/libc.so.6
}
initial="$(runtime_digest)"
# Only the frozen archive qualifies as the read-only input for mixed jobs.
# Validate it once before spawning an unprivileged process or taking timings.
invalid="$(find /trees/large ! -type d ! \( -type f -links 1 \) -print -quit)"
test -z "$invalid"
busybox chown -R 0:0 /trees/large
busybox chmod -R a-w /trees/large
busybox mkdir -m 700 /tmp/pilot-outputs
busybox chown 1000:1000 /tmp/pilot-outputs
busybox mkdir -m 700 /trees/edit
busybox chown 1000:1000 /trees/edit
busybox mkdir /trees/policy
busybox mkdir /trees/policy/private /trees/policy/more
for f in plain sibling private/token more/file hard; do printf ok > "/trees/policy/$f"; done
printf new >/trees/policy/replacement
busybox ln -s plain /trees/policy/plain-link
busybox ln /trees/policy/hard /trees/policy/plain-hard
busybox chown -R 1000:1000 /trees/policy
busybox mkdir -p /trees/io/sub
for f in empty sub/a sub/b; do : >"/trees/io/$f"; done
i=0
while test "$i" -lt 513; do
    printf 0123456789abcdef
    i=$((i+1))
done >/trees/io/pattern
busybox chmod 0777 /trees/io /trees/io/sub
busybox chmod 0666 /trees/io/empty /trees/io/sub/* /trees/io/pattern
busybox sh /workloads-fixture.sh
busybox insmod /pilot_ro.ko
loaded=yes
timeout 20 /pilot-guest --check-disconnect
# Includes two complete search matrices under CPU emulation.
timeout 720 /pilot-guest
test "$(runtime_digest)" = "$initial"
echo "PASS runtime program and library digests unchanged"
busybox rmdir /tmp/pilot-outputs
busybox rmdir /trees/edit
cleanup
trap - EXIT
test ! -e /dev/pilot_ro
test ! -e /trees/policy
test ! -e /trees/io
test ! -e /trees/workload
test ! -e /run/pilot-kernel-test
echo PILOT-TEARDOWN-DONE
