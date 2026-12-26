// Redirect only the two imports in the guest bundle. The shipped code and
// the adapter's own imports always resolve to the original implementations.
import assert from "node:assert/strict";
import {createRequire} from "node:module";
import {dirname, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const {build} = createRequire(import.meta.url)(process.env.ESBUILD_MODULE ?? "esbuild");
const here = dirname(fileURLToPath(import.meta.url));
const outfile = process.argv[2];
assert(outfile, "Supply the path of the guest's /pilot-test/src/runtime/main.mjs");
const imports = new Map([
    [resolve(here, "../../src/tools/builtin/BashTool.ts"), "../../policy/path/native/native-fuse-runner.js"],
    [resolve(here, "../../src/policy/network/NetworkSandbox.ts"), "./worker/WorkerRuntimeResource.js"],
]);

await build({
    entryPoints: [resolve(here, "main.ts")], outfile, bundle: true,
    platform: "node", format: "esm", packages: "external", target: "node24",
    plugins: [{
        name: "kernel-read-experiment",
        setup(builder) {
            builder.onResolve({filter: /\/(native-fuse-runner|WorkerRuntimeResource)\.js$/}, ({importer, path}) => {
                if (imports.get(importer) !== path) return;
                imports.delete(importer);
                return {path: resolve(here, "adapter.ts")};
            });
            builder.onEnd(() => assert.equal(imports.size, 0, "Missing worker or Bash import in the test bundle"));
        },
    }],
});
