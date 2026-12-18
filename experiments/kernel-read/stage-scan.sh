#!/bin/bash
# Add the real extension comparison to a fresh stage.sh image, without plugins.
set -euo pipefail
out="$(realpath "${1:?Supply the existing guest stage}")"
cd "$(dirname "$0")/../.."
test -f "$out/pilot_ro.ko"
base="${2:-a69f5637ac0f32b6d422714ecf93e16e65ecf9c3}"
stock="$(mktemp -d)"
trap 'rm -rf -- "$stock"' EXIT
git archive "$base" src | tar -xf - -C "$stock"
mkdir -p "$stock/experiments/kernel-read" "$out/usr/local/lib/pilot"
cp experiments/kernel-read/{scan,checkpoint}.ts "$stock/experiments/kernel-read/"
cp build/kernel-scan/{pilot-scan-broker,pilot_ro.ko} "$out/"
cp build/kernel-scan/scan-client.node "$out/usr/local/lib/pilot/"
node --input-type=module - "$stock" "$out" <<'JS'
import {createRequire} from "node:module";
const {build} = createRequire(import.meta.url)(process.env.ESBUILD_MODULE ?? "esbuild");
const [, , stock, out] = process.argv;
for (const [source, name] of [[stock, "stock"], [process.cwd(), "scan"]]) {
    await build({
        entryPoints: [source + "/experiments/kernel-read/scan.ts"],
        outfile: out + "/pilot-test/src/runtime/" + name + ".mjs",
        bundle: true, platform: "node", format: "esm", packages: "external", target: "node24",
    });
}
JS
cp experiments/kernel-read/run-scan.sh "$out/run-guest.sh"
echo "Prepared production scan comparison with $(git rev-parse "$base")"
