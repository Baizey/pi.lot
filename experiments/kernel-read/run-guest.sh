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
busybox mkdir /trees/policy
busybox mkdir /trees/policy/private /trees/policy/more
for f in plain sibling private/token more/file hard; do printf ok > "/trees/policy/$f"; done
printf new >/trees/policy/replacement
busybox ln -s plain /trees/policy/plain-link
busybox ln /trees/policy/hard /trees/policy/plain-hard
busybox chown -R 1000:1000 /trees/policy
busybox insmod /pilot_ro.ko
trap 'busybox rmmod pilot_ro' EXIT
busybox timeout 330 /pilot-guest
busybox rmmod pilot_ro
trap - EXIT
test ! -e /dev/pilot_ro
echo PILOT-TEARDOWN-DONE
