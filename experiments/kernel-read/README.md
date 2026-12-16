# Read-only kernel view experiment

This is a development branch of the filesystem backend for an isolated, disposable Linux VM. The normal extension, install hook and sandbox use FUSE exactly as before. There is no runtime switch, privileged installer or supported host deployment. Keep the module off machines with real data or untrusted tasks.

## What runs

The guest stacks `pilot_ro` on a directory on its ext4 root. Each mount has its own controller, base policy, ONCE policy and request sequence. A controller can attach only once. The trusted guest launcher creates the mounts, drops user and group privileges and passes control descriptors to the test process. A worker receives a read-only, no-exec, nodev, nosuid bind of one view over `/trees`. Its root remains pi.lot's FUSE mount. The network sandbox and the rest of the Bash lifecycle stay in place.

The guest bundle redirects two imports for the test only. The adapter wraps the regular FUSE runner and the existing worker bind argument builder. The harness picks a fresh view for each hybrid call. No user command or environment setting can select a source. The direct Pi and stock pi.lot baselines run without this extra view.

## Policy and lifecycle

- The TypeScript controller subscribes to `NativeFilesystemPolicyView` and publishes the same `PILOTNP2` base snapshots as FUSE, including the protected memory tree. Base writes complete synchronously. The existing `NativeFilesystemPolicyBridge` publishes ONCE updates, handles read misses and reports denials.
- Initial access requires both snapshots. The kernel matches absolute backing paths by layer priority, longest component prefix and first rule on a tie. Base decisions take precedence over ONCE. A more specific grant cannot override the protected tree. Writes and mmap rules cannot authorize reads.
- Opens, regular reads and directory iteration check the current decision and backing path. Known allows stay in the kernel. A miss releases the policy lock before asking userspace. A reply must identify the pending request and both current revisions. Approval also requires a matching grant in the latest snapshots. A bare ALLOW cannot authorize access.
- Closing either endpoint, malformed or conflicting updates, rollback, event queue overflow and interrupted approval waits end access to the view. A stopped mount cannot be reattached. A STOP frame wakes the outstanding control read before the guest closes its descriptor.
- The guest tests include an open handle during revocation, source replacement, a stale approval after revocation, cancellation during a prompt, isolation between simultaneous mounts, a protected tree, malformed publication, write denial and rejected links. They use scripted user choices through the normal policy runtime. No model is involved.

## Limits

This experiment supports a canonical non-root directory on the original ext4 root. It rejects symlink traversal, multiply-linked regular files, nested mounts, encrypted nodes, casefold-enabled filesystems and idmapped root mounts. Execution, writes, shared and private mappings, special files and asynchronous reads through the upper filesystem are outside the experiment. Directory names and metadata are not individually protected. Rechecking a pinned lower path does not make concurrent host renames atomic with I/O.

The fixture keeps broker control paths outside the source and uses a trusted guest root. The test controller consumes one libuv reader per live view and serializes misses within a view. Production would need a bounded event-driven transport, a trusted per-call mount lifecycle, protected control paths, parity tests under contention and a reviewed installation and signing strategy. Unsupported views must select the existing FUSE backend before launching a command. Never replay a command after a failed launch.

## Reproduce

Use the repository's normal built native helpers and installed dependencies, a compatible x86-64 build host and matching guest kernel headers with module build tools. We tested Debian's 6.12.117+deb13-amd64 kernel, Node 24.24.0, Pi 1.10.0 and libfuse 3.18.3. The experiment also needs esbuild on the build machine. Set `ESBUILD_MODULE` to an absolute path to the package if installed separately. The checkout needs Git object `70233e6` for the frozen fixture.

From the repository root, build a **new staging directory**. This command never loads a module.

```bash
node_modules/.bin/tsc -p experiments/kernel-read
bash experiments/kernel-read/stage.sh /path/to/guest-kernel-build /path/to/new-stage
```

Copy the contents of the staging directory into the root of a fresh offline guest image. Supply the normal Linux pi.lot prerequisites, BusyBox with module applets, a working FUSE mount helper, devtmpfs, procfs, sysfs, networking and user namespaces. Provide a writable home and runtime directory for UID and GID 1000 at `/home/pilot` and `/run/user/1000`. Use a disposable VM with no host shares and no external network. The guest must already permit this test module. Do not change host signing or kernel security settings.

Only inside that guest, as root, run the following once. The launcher checks the marker, drops privileges for the test runner and unmounts the views on exit. Never install the launcher setuid.

```sh
busybox touch /run/pilot-kernel-test
busybox chmod 600 /run/pilot-kernel-test
busybox sh /run-guest.sh
```

Expect four policy check messages, 21 `PILOT_BENCH` records, `PASS kernel read experiment` and `PILOT-TEARDOWN-DONE`. Check the guest kernel log for warnings or errors. Recreate the guest before another run.

Each variant runs a warmup followed by six measured searches across 4,130 TypeScript files in all six orders. The runner checks the actual mounted device, flags, FUSE root, absence of inherited controller descriptors in Bash, broker cleanup and the sorted digest of 1,090 matching lines. Discard round zero. Compare medians of `grepMs` for search time and `ms` for the whole tool call. Module load and privileged creation of the independent views happen before measurement. Lower filesystem caches may be warm. The emulated guest cannot predict native hardware speed.

To validate the captured guest log and report the two medians and individual search samples, run `node experiments/kernel-read/check.mjs /path/to/guest-console.log` on the build host.
