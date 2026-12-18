#!/bin/bash
# Produce files for an offline disposable guest image. Never loads the module.
set -euo pipefail
headers="$(realpath "${1:?Supply the target kernel build directory}")"
mkdir -- "${2:?Supply a new staging directory}"
out="$(realpath "$2")"
cd "$(dirname "$0")/../.."
test -f build/native-rust.json
test -d node_modules/@earendil-works/pi-coding-agent
make -j1 W=1 PILOT_EXPERIMENT=1 -C "$headers" M="$PWD/native/kernel" modules
cp native/kernel/pilot_ro.ko experiments/kernel-read/run-guest.sh "$out/"
cp experiments/kernel-read/workloads-fixture.sh "$out/"
compile() {
    cc -std=c17 -O2 -Wall -Wextra -Werror "experiments/kernel-read/$1.c" -o "$out/$2" "${@:3}"
}
compile guest pilot-guest
compile io-checks io-checks
compile runtime-checks runtime-checks
compile mmap-checks mmap-checks
compile write-checks write-checks
compile edit-edges edit-edges
compile cow-checks cow-checks
compile shared-checks shared-checks
compile transport pilot-transport.node -fPIC -shared -I"${NODE_INCLUDE:-/usr/include/node}" -I"${UV_INCLUDE:-/usr/include}"
mkdir -p "$out/pilot-test/"{build,src/runtime}
cp build/{pi-*-native,native-rust.json} "$out/pilot-test/build/"
node experiments/kernel-read/bundle.mjs "$out/pilot-test/src/runtime/main.mjs"
cp -a node_modules "$out/"

# Match the corpus used before and after the FUSE changes in PR 29.
fixture="$out/trees/large"
mkdir -p "$fixture/p1"
git archive 70233e672b66a8c077395cd52ddba781a1101fd7 | tar -xf - -C "$fixture/p1"
for n in {2..10}; do cp -a "$fixture/p1" "$fixture/p$n"; done
export LC_ALL=C
test "$(find "$fixture" -type f -name '*.ts' | wc -l)" = 4130
hash="$(grep -r --include='*.ts' -hF -- NetworkDecision "$fixture" | sort | sha256sum)"
test "${hash%% *}" = bd427141fd67acb320fc3987d16eb4c59018053526ce83e5cd78982d9cf3e898
echo "Prepared the kernel read experiment in $out"
