import {spawnSync} from "node:child_process";
import {existsSync, readdirSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {nativeContractTests} from "./native-contract-tests.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));

export class TestRunner {
    #run;
    #testFiles;
    #hasFuse;
    #log;

    constructor({
        run = runCommand,
        testFiles = () => readdirSync(new URL("../test", import.meta.url)),
        hasFuse = () => existsSync("/dev/fuse"),
        log = console.log,
    } = {}) {
        this.#run = run;
        this.#testFiles = testFiles;
        this.#hasFuse = hasFuse;
        this.#log = log;
    }

    all() {
        this.#run("npm", ["run", "build"]);
        const executed = this.native({build: false});
        this.runtime(executed);
    }

    native({host = false, build = true} = {}) {
        if (host && !this.#hasFuse()) {
            throw new Error("Local filesystem/network integration needs /dev/fuse. Run from your normal Linux terminal outside pi.lot's Bash sandbox. No mounted tests were run.");
        }
        if (build) this.#run(process.execPath, ["scripts/build-native.mjs"]);
        this.#run("cargo", ["test", "--locked", "--manifest-path", "native/rust/Cargo.toml"]);
        this.#log(`\n=== Native Pi extension contracts${host ? " (local filesystem/network integration)" : " (mount-free)"} ===`);
        const tests = nativeContractTests(host);
        this.#nodeTests(tests);
        this.#log(host
            ? "\nNative Pi extension integration passed, including mounted filesystem and network contracts."
            : "\nMount-free native contracts passed. npm run test:native:host additionally tests real FUSE/network behavior from your normal Linux terminal.");
        return tests;
    }

    runtime(executed = []) {
        const omitted = new Set(executed);
        const tests = this.#testFiles()
            .filter((name) => /\.test\.(ts|mjs)$/.test(name))
            .sort().map((name) => `test/${name}`)
            .filter((file) => !omitted.has(file));
        this.#nodeTests(tests);
    }

    #nodeTests(tests) {
        // Without explicit files, Node falls back to its own discovery.
        if (tests.length === 0) return;
        this.#run(process.execPath, ["--import", "jiti/register", "--test", ...tests]);
    }
}

function runCommand(command, arguments_) {
    const result = spawnSync(command, arguments_, {cwd: root, env: process.env, stdio: "inherit"});
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
}
