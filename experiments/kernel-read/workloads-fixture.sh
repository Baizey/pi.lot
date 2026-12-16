#!/bin/sh
# Run once in the offline experiment guest, before mounting any views.
set -eu
test -f /run/pilot-kernel-test
test -d /trees/large
umask 022
busybox mkdir /trees/workload
cd /trees/workload
busybox mkdir src 'src/sub dir' data
printf 'title\nitem alpha\nitem beta\n' >src/a.txt
printf 'item gamma\n' >'src/sub dir/café.txt'
printf 'item delta\n' >'src/sub dir/delta test.txt'
printf 'ignored\n' >src/.hidden
busybox ln -s src/a.txt current
busybox ln -s src linked
: >data/empty
busybox dd if=/dev/zero of=data/page.bin bs=4096 count=1 2>/dev/null
printf '\376\377ABCDEF\n' >>data/page.bin
# A real index and loose objects exercise Git's read-only mmap and zlib paths.
git init --quiet --template= .
git add -- src/a.txt data/empty
git -c user.email=guest@example.invalid -c user.name=Guest commit --quiet -m initial
busybox chown -R 1000:1000 /trees/workload
