// After npm run build:native, run with node --import jiti/register scripts/benchmark-sandbox.ts.
// Measures real setup components in isolation. No mounts, namespace entry or network traffic.
import {statSync} from "node:fs";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {TlsCertificateAuthority} from "../src/policy/network/TlsCertificateAuthority.js";
import {ClientTrust} from "../src/policy/network/trust/ClientTrust.js";
import {resolveNativeExecutable} from "../src/runtime/NativeExecutable.js";

const helpers = ["pi-fuse-native", "pi-exec-clean-native", "pi-tcp-gateway-native", "pi-network-queue-native"] as const;
const warmups = 3;
const samples = 41;
const extraHosts = 5;

async function sample() {
    const runtimeDirectory = await mkdtemp(path.join(tmpdir(), "pilot-sandbox-bench-"));
    try {
        const start = performance.now();
        for (const helper of helpers) resolveNativeExecutable(helper);
        const verified = performance.now();
        const ca = await TlsCertificateAuthority.create();
        const signed = performance.now();
        const trust = await ClientTrust.create({runtimeDirectory, interceptionCa: ca.certificatePem});
        const ready = performance.now();
        await ca.secureContext("first.test");
        const first = performance.now();
        for (let i = 0; i < extraHosts; i++) await ca.secureContext(`host-${i}.test`);
        const end = performance.now();
        return {
            roots: trust.javaTrustStoreAliases.length,
            verification: verified - start,
            authority: signed - verified,
            clientTrust: ready - signed,
            trustSetup: ready - verified,
            setup: ready - start,
            firstTlsContext: first - ready,
            setupWithFirstTlsContext: first - start,
            perAdditionalHost: (end - first) / extraHosts,
        };
    } finally {
        await rm(runtimeDirectory, {recursive: true, force: true});
    }
}

const results = [];
for (let i = -warmups; i < samples; i++) {
    const result = await sample();
    if (i >= 0) results.push(result);
}
const helperBytes = helpers.reduce((total, name) => total + statSync(resolveNativeExecutable(name)).size, 0);
console.log({node: process.version, samples, warmups, extraHosts, helperBytes, roots: results[0].roots});
for (const metric of [
    "verification", "authority", "clientTrust", "trustSetup", "setup", "firstTlsContext", "setupWithFirstTlsContext", "perAdditionalHost",
] as const) {
    const times = results.map((result) => result[metric]).sort((a, b) => a - b);
    const percentile = (fraction: number) => times[Math.ceil(samples * fraction) - 1].toFixed(2);
    console.log(`${metric} (ms) median ${percentile(0.5)}, p95 ${percentile(0.95)}`);
}
