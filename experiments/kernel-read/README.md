# Kernel filesystem experiment

This is a development branch of the filesystem backend for an isolated, disposable Linux VM. The normal extension, install hook and sandbox use FUSE exactly as before. There is no runtime switch, privileged installer or supported host deployment. Keep the module off machines with real data or untrusted tasks.

## What runs

The guest stacks one of two filesystems on a directory on its ext4 root. Each mount has its own controller, base policy, ONCE policy and request sequence. A controller can attach only once. The guest broker runs in a private mount namespace. It starts Node as UID and GID 1000 with a private socket. It accepts a numeric slot and an operation, never a path. A request mounts the fixed source, passes one controller over the socket and drops the broker's copy. The socket and controllers are close-on-exec. Both worker mounts use noexec, nodev and nosuid. The rest of the worker root remains on pi.lot's FUSE mount. The network sandbox and the rest of the Bash lifecycle stay in place.

The guest bundle redirects two imports for the test only. The adapter wraps the regular FUSE runner and the existing worker bind argument builder. The harness picks a fresh view for each hybrid call. No user command or environment setting can select a source. The direct Pi and stock pi.lot baselines run without this extra view. The broker starts empty, admits up to 16 live test views and unmounts and removes each on release. It acts as a subreaper to collect orphaned descendants. Unexpected unreleased views and live children fail the run even if recovery succeeds.

| Guest filesystem | Fixed broker source and bind destination | Mode | Scope |
| --- | --- | --- | --- |
| `pilot_ro` | `/trees` | Read-only | Repository scans, read workloads and the search benchmark |
| `pilot_edit` | `/trees/edit` | Read and write | File and directory tests and the edit benchmark in a private, disposable directory |

The edit mount requires a separate broker operation. The module refuses any other source for that filesystem type, refuses writable mounts of `pilot_ro` and rejects remounts. The registered Bash edit comparison uses a separate in-memory database with read access and one stored write grant limited to `/trees/edit`. The search session keeps every non-read default denied and has no stored write grant.

## Policy and lifecycle

- The TypeScript controller subscribes to `NativeFilesystemPolicyView` and publishes the same `PILOTNP2` base snapshots as FUSE, including the protected memory tree. Base writes complete synchronously. The existing `NativeFilesystemPolicyBridge` publishes ONCE updates, handles read and write misses and reports denials.
- Initial access requires both snapshots. The kernel matches absolute backing paths by layer priority, longest component prefix and first rule on a tie. Base decisions take precedence over ONCE. A more specific grant cannot override the protected tree. Read, write and mmap rules remain independent. Writes also protect the ancestors of the memory directory against replacement.
- Opens, regular reads, seeks and directory iteration check the current decision, backing identity and lower permissions. Splice and sendfile copy through the checked read iterator. Known allows stay in the kernel. A miss releases the policy lock before asking userspace. A reply must identify the pending request and both current revisions. Approval also requires a matching grant in the latest snapshots. A bare ALLOW cannot authorize access.
- Closing either endpoint, malformed or conflicting updates, rollback, event queue overflow and interrupted approval waits end access to the view. A stopped mount cannot be reattached. A guest-only Node addon polls controller readiness on the event loop. Each callback reads up to 16 messages. Idle controllers do not park filesystem workers. Cancellation stops polling and sends STOP to wake pending approvals before the broker releases the mount.
- Both views accept shared and private read-only mappings. These cannot gain write or execute access through mprotect. Each file fault checks the current read grant, lower path and permissions, even for cached upper pages. Faults never prompt. There is no direct lower mapping, fault-around or readahead.
- Only the edit view supports private, read-write mappings. These require an O_RDWR handle, lower read and write permissions and simultaneous read, write and mmap grants at setup and on each new file fault. Linux makes anonymous copies for private writes. Revocation blocks new file faults but cannot retract data already mapped or copied. Shared writable mappings and executable mappings remain denied.

## Regular-file edits

- Destructive opens, writes, truncation, sync and file operations use the current write grant. As in FUSE, opening a file read-write requires write authority. Each read, including a mapping fault, requires separate read authority. Lower I/O uses the calling credentials.
- The edit view handles regular-file creation, truncation, positioned and vectored writes, append, pipe splice, file range copies, fsync, fdatasync, unlink, mkdir and directory sync. A read-only create checks both read and write authority before creation. Upper state is allocated before the lower node is created.
- File renames within and between directories require read access to the source as well as write access to both names. This prevents moving read-denied contents to a readable path. After any prompts, the view locks the lower parents, verifies their names and both child identities, and checks all three grants in one pair of snapshots. Ordinary replacement and RENAME_NOREPLACE are supported.
- Regular-file timestamp changes preserve ext4 precision. Only user.* extended attributes on regular files are forwarded. Attribute value and name queries, including size probes, require an existing read grant. Setting and removing attributes require an existing write grant. These callbacks never prompt.
- The view rechecks the pinned path after policy waits. For a changed target, destructive opens return a denial to prevent an automatic stale-path retry from acting on a replacement. A successful rename permanently retires the old wrapper. Old handles may fail even when ordinary Linux file handles would still work.
- Writes through a given wrapper invalidate its cached file pages. Truncation also drops private copies on pages beyond the new EOF. Completed writes persist after cancellation.

## What the guest checks

- The broker first simulates a failed client with an orphaned child pinning a view. Only this test expects the two cleanup diagnostics. It checks the exit status, reaps the child, verifies there are no other children, unmounts without lazy detach and removes the mount point.
- The policy checks compare 48 reads with the TypeScript evaluator and exercise malformed or conflicting updates, missing or stale grants, queue overflow, prompt cancellation, retained handles, permission changes, links and replacement. The concurrency checks run six controllers on the default Node pool and exercise a truncated descriptor transfer, busy unmount, stale duplicate release, invalid slot and over-capacity requests.
- The C probes cover vectored I/O, offsets, sendfile, splice, directory cookies, denied mutations, page boundaries, partial EOF, same-size changes, truncation, replacement and mappings after close and revocation. Expected SIGBUS faults run in non-dumpable children and are reaped.
- The edit tests cover rejected creates with no residue, O_EXCL, sparse writes, simultaneous appends, denied truncation, cancellation during a prompt, stale grants, concurrent moves in opposite directions, replacement of a parent or target during approval, lower permissions, timestamp precision and binary extended attributes. Private mapping tests exercise fork isolation, msync, discard, truncation, regrowth and independent revocation of each grant.
- Raw Pi, stock pi.lot and the edit view run the same Bash workload with redirection, tee, binary I/O, timestamp changes, directory creation, cross-directory replacement and deletion. The harness verifies output and backing bytes after teardown. Another test cancels a shell and child sharing an open output file.
- The same registered pi.lot Bash tool executes stock and hybrid Git, grep, ripgrep, find, parallel xargs, process substitution, checksum, tar, sed, awk and Node workloads against fixed outputs. The guest also tests simultaneous Bash calls, nonzero exit, pre-cancellation, cancellation during a child process, timeout and recovery.
- The harness compares user processes and zombie state, its own descriptor targets, mounts and directory entries under the guest home, runtime, shared memory and temporary directories. It checks broker counts, control descriptor closure and absence of mount directories. The guest shell removes its fixtures, unloads the test module and consumes the marker.
- Pi saves full output when the display preview truncates. The runner gives Pi a dedicated guest temporary directory. After each timed call the harness checks the returned log path, type, owner, link count and contents against the result, consumes that file and checks that no unexpected files remain. This leaves real Pi session logs untouched.

## Limits

This experiment supports a canonical non-root directory on the original ext4 root. It rejects symlink traversal, multiply-linked regular files, nested mounts, encrypted nodes, casefold-enabled filesystems and idmapped root mounts. Execution, shared writable mappings, direct and asynchronous I/O, directory removal and moves, chmod, chown and special files remain unsupported. The guest kernel does not export the lower path security hooks needed for rmdir, chmod or chown. Trusted fixture cleanup removes the temporary directories. The edit view rejects some otherwise valid creates, including modes that would prevent the owner from opening the resulting file. It denies data writes to immutable, append-only and set-ID files.

Mapped pages may remain readable or stale after authorization or backing changes. New faults compare size, mtime, ctime and the lower version where available. This cannot guarantee coherence under concurrent mutation. Directory names and stat metadata are not individually protected. Rechecking a pinned lower path does not make concurrent host renames atomic with I/O.

The fixture keeps broker control paths outside the source and uses a trusted guest root. The transport is scoped to one Node event loop and a trusted, fixed-path guest. Broker operations are synchronous. Each view serializes misses. Production still needs reviewed privileged provisioning, protected control paths, a kernel compatibility and signing strategy, workload eligibility checks, and broader race and resource-pressure testing. Unsupported views must select the existing FUSE backend before launching a command. Never replay a command after a failed launch.

## Reproduce

Use the repository's normal built native helpers and installed dependencies, a compatible x86-64 build host and matching guest kernel headers with module build tools. We tested Debian's 6.12.117+deb13-amd64 kernel, Node 24.24.0, Pi 1.10.0 and libfuse 3.18.3. The build machine needs esbuild and the Node-API and libuv headers. Set `NODE_INCLUDE` and `UV_INCLUDE` if they live outside `/usr/include/node` and `/usr/include`. Set `ESBUILD_MODULE` to an absolute path to the package if installed separately. The checkout needs Git object `70233e6` for the frozen fixture.

From the repository root, build a **new staging directory**. This command never loads a module.

```bash
node_modules/.bin/tsc -p experiments/kernel-read
bash experiments/kernel-read/stage.sh /path/to/guest-kernel-build /path/to/new-stage
```

Copy the contents of the staging directory into the root of a fresh offline guest image. Supply the normal Linux pi.lot prerequisites, BusyBox with module applets, GNU coreutils and findutils, Git, grep, ripgrep, sed, awk, cmp, tar, tee, tr, a working FUSE mount helper, devtmpfs, procfs, sysfs, networking and user namespaces. Provide root-owned `/trees` and `/mnt` with no group or other write permissions and no pre-existing `/trees/edit` or `/mnt/pilot-N` directories. Provide a writable home and runtime directory for UID and GID 1000 at `/home/pilot` and `/run/user/1000`. Use a disposable VM with no host shares and no external network. The guest must already permit this test module. Do not change host signing or kernel security settings.

Only inside that guest, as root, run the following once. The launcher checks the marker, drops privileges for the test runner and unmounts the views on exit. Never install the launcher setuid.

```sh
busybox touch /run/pilot-kernel-test
busybox chmod 600 /run/pilot-kernel-test
busybox sh /run-guest.sh
```

Expect `PILOT-DISCONNECT-DONE`, the policy, I/O and Bash pass messages, three `EDIT_BENCH` records, 21 `PILOT_BENCH` records, `PASS kernel read experiment` and `PILOT-TEARDOWN-DONE`. Check the guest kernel log for warnings or errors. Recreate the guest before another run.

The edit comparison times five batches per variant inside one Bash call after an untimed pass creates the destinations. Each batch creates 32 temporary files one at a time, renames each over an existing file in a second directory and verifies its contents. The timer excludes Bash and Node startup, teardown and the final independent backing checks. These are small buffered edits with no durability barrier. The variants run in fixed order, so treat small differences cautiously.

Each variant runs a warmup followed by six measured searches across 4,130 TypeScript files in all six orders. The runner checks the actual mounted device, flags, FUSE root, absence of inherited controller descriptors in Bash, broker cleanup and the sorted digest of 1,090 matching lines. Discard round zero. Compare medians of `grepMs` for search time and `ms` for the whole tool call. The full tool interval includes on-demand view creation and teardown. Module loading, session startup, fixture setup and post-call resource comparisons happen outside measurement. Device numbers can be reused after unmount. Lower filesystem caches may be warm. The emulated guest cannot predict native hardware speed.

To validate the captured guest log and report medians and individual samples, run `node experiments/kernel-read/check.mjs /path/to/guest-console.log` on the build host.
