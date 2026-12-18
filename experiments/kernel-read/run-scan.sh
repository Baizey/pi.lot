#!/bin/sh
# Disposable offline guest only. Use with stage-scan.sh.
set -eu
test "$(id -u)" = 0
test -f /run/pilot-kernel-test
test ! -e /dev/pilot-scan
test ! -e /dev/pilot_ro
cd /
owner=
loaded=no
cleanup() {
    if test -n "$owner"; then kill "$owner"; wait "$owner"; fi
    if test "$loaded" = yes; then busybox rmmod pilot_ro; fi
    busybox rmdir /trees/edit /tmp/pilot-outputs
    busybox rm /run/pilot-kernel-test
}
busybox mkdir -m 700 /trees/edit /tmp/pilot-outputs
trap cleanup EXIT
busybox chown 1000:1000 /trees/edit /tmp/pilot-outputs
busybox chown -R 0:0 /trees/large
busybox chmod -R a-w /trees/large
measure() {
    bundle=scan
    if test "$1" = stock; then bundle=stock; fi
    timeout 240 /usr/bin/setpriv --reuid=1000 --regid=1000 --clear-groups /usr/bin/env -i \
        HOME=/home/pilot USER=pilot LOGNAME=pilot SHELL=/bin/bash LC_ALL=C \
        PATH=/usr/bin:/bin:/usr/sbin:/sbin:/home/pilot/.pi/agent/bin \
        XDG_RUNTIME_DIR=/run/user/1000 TMPDIR=/tmp/pilot-outputs \
        /usr/bin/node "/pilot-test/src/runtime/$bundle.mjs" "$@"
}
measure off 1
busybox insmod /pilot_ro.ko
loaded=yes
test "$(awk '$2 ~ /^pilot_/ {print $2}' /proc/filesystems)" = pilot_ro
echo "PASS only pilot_ro registered"
reject() {
    result=0
    timeout 3 /pilot-scan-broker 1000 "$1" || result=$?
    test "$result" = 1 && test ! -e /dev/pilot-scan || exit 1
}
reject /trees/edit
busybox mkdir -m 555 /trees/unsupported
busybox ln -s ../large /trees/unsupported/alias
reject /trees/unsupported
busybox rm /trees/unsupported/alias
busybox rmdir /trees/unsupported
echo "PASS rejected writable and linked scan roots"
/pilot-scan-broker 1000 /trees/large &
owner=$!
for i in $(busybox seq 1 200); do
    test ! -f /dev/pilot-scan/root || break
    busybox sleep .05
done
test -f /dev/pilot-scan/root
measure checks 1
measure auto 4
measure stock 4
measure raw 4
# Hold a real pin across SIGTERM. While the broker drains, a fresh
# acquisition must fall back, and the original release must still succeed.
timeout 20 /usr/bin/setpriv --reuid=1000 --regid=1000 --clear-groups /usr/bin/env -i /usr/bin/node -e '
    const fs = require("node:fs");
    const client = require("/usr/local/lib/pilot/scan-client.node");
    const held = client.acquire();
    if (!held) process.exit(1);
    fs.writeFileSync("/trees/edit/draining", "");
    function check() {
        const next = client.acquire();
        if (next) {
            client.release(next.fd);
            return setTimeout(check, 100);
        }
        client.release(held.fd);
        fs.unlinkSync("/trees/edit/draining");
    }
    setTimeout(check, 100);
' &
probe=$!
for i in $(busybox seq 1 200); do
    test ! -f /trees/edit/draining || break
    busybox sleep .05
done
kill "$owner"
wait "$probe"
wait "$owner"
owner=
echo "PASS broker drained its active client"
trap - EXIT
cleanup
test ! -e /dev/pilot-scan
test ! -e /dev/pilot_ro
echo PILOT-TEARDOWN-DONE
