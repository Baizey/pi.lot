// Keep native contract selection shared by the test entry points.
const nativeContracts = [
    "test/native-fuse-callbacks.test.ts",
    "test/native-fuse-mount-completion.test.ts",
    "test/native-fuse-contract.test.ts",
    "test/native-fuse-protocol.test.ts",
    "test/native-fuse-broker-integration.test.ts",
    "test/native-filesystem-policy-view.test.ts",
    "test/builtin-path-authorization.test.ts",
    "test/path-policy.test.ts",
    "test/path-validation.test.ts",
    "test/network-policy-authorizer.test.ts",
    "test/network-policy-logic.test.ts",
    "test/network-policy.test.ts",
    "test/network-sandbox-lifecycle.test.ts",
    "test/host-credential-ipc-config.test.ts",
    "test/client-trust.test.ts",
    "test/managed-child-process.test.ts",
    "test/native-fuse-snapshot.test.ts",
    "test/native-fuse-broker.test.ts",
    "test/native-network-queue.test.ts",
    "test/native-process.test.ts",
    "test/native-build-flags.test.ts",
    "test/native-executable.test.ts",
    "test/native-rust-integration.test.ts",
];
const hostContracts = [
    "test/native-fuse.test.ts",
    "test/native-fuse-mmap.test.ts",
    "test/native-fuse-session-broker.test.ts",
    "test/bash-sandbox.test.ts",
    "test/network.test.ts",
];

export function nativeContractTests(host = false) {
    return host ? [...nativeContracts, ...hostContracts] : [...nativeContracts];
}
