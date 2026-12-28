# Policy system

pi.lot uses one session-owned policy runtime for the root agent and its subagents. Policies apply to concrete filesystem or network effects, not to command names or the model's stated intent.

See the [documentation index](README.md) and [installation guide](installation.md) for setup; [security](security.md) describes the boundary's limitations.

## Mediated surfaces

| Surface | Enforcement |
| --- | --- |
| `read` | Checks filesystem-read policy before reading a path. |
| `edit`, `write` | Check filesystem-write policy before changing a path. |
| `bash` | Runs with a FUSE-backed host filesystem and private network gate. |
| `web_search` | Uses trusted extension-side HTTP with method/URL policy checks. |
| `archive_list`, `archive_fetch` | Root-only archive reads; each host HTTP method/URL is policy-checked. List/download POSTs require `web_write`. |
| Subagents | Use principal-specific policy state and the same mediated built-ins. |

Every Bash call includes a short purpose. Bash commands start in Pi's current working directory, but that directory is not a security boundary: access elsewhere on the host is handled by the same policy runtime.

## Filesystem mediation

The Bash worker sees the host filesystem through a FUSE policy mount. Operations are evaluated as:

- filesystem read;
- filesystem write (including delete); or
- writeback of dirty shared mappings, governed by the separate `fs_mmap_paths` path policy.

Multi-path operations such as rename can require approval for both paths. Direct `read`, `edit`, and `write` tool calls use the same policy runtime without launching the Bash worker.

Each Bash call has its own mount and once-only grants. Opens and native I/O callbacks check live policy and fail closed when policy control state is invalid or unavailable. Read-only opens support cached reads and read-only shared `mmap`; policy changes do **not** revoke already-cached or mapped data. By default, writable descriptors use direct I/O and do not support shared mappings.

Ordinary writable opens and I/O use direct I/O without checking `fs_mmap_paths`. On kernels that support FUSE shared mappings on direct-I/O handles, Pilot checks `fs_mmap_paths` only when the kernel sends dirty mapped pages for writeback. Before writing those bytes to the backing file, Pilot requires live `FS_READ`, `FS_WRITE`, and `FS_MMAP` authority and validates the retained file identity. Ordinary writes and truncation still use `FS_WRITE`, including `O_TRUNC`. Neither `mmap()` itself nor individual memory stores go through the policy flow. A denial leaves the backing bytes untouched by that writeback, but may surface later at flush, sync, or Bash completion. Cached reads are not individually checked or revocable.

Closing a read-only descriptor skips the empty FUSE flush callback and need not wait for writes on other handles. Use explicit sync on the writer when ordering matters. Writable handles keep their flush behavior.

For ordinary mount completion, both the session broker and standalone runner retain a frontend mount descriptor from before worker startup. On normal completion, after the worker tree stops and **before policy-bridge teardown**, they run frontend `syncfs` to drain mapped writes and observe writeback errors, even after application descriptors have closed. This has a separate **30-second approval-aware execution budget**. Drain failures are propagated, or aggregated with run/cleanup failures, not reported as successful completion. It is not a backing-storage durability guarantee or lossless shutdown: cancellation, forced teardown, revocation, daemon/control loss, and timeout can still lose dirty data.

Do not concurrently access shared host databases through Bash mounts: backing-file locks do not coordinate with host processes or other calls, even with rollback journaling. Use isolated disposable copies with a single writer. Replaced or unlinked file handles can fail closed rather than retain normal POSIX behavior. A denied page-cache fill may report `EIO`; consult the policy-denial output rather than assuming a disk failure. See [filesystem limitations](security.md#known-limitations) for cache, metadata, alias, and pathname-race boundaries.

## Session sandboxing settings

```text
/sandboxing
/sandboxing network-inspection on
/sandboxing network-inspection off
```

Bare `/sandboxing` opens terminal settings or reports values in other modes. Changes apply to new Bash calls, including subagents; running calls and mappings are unchanged. Network inspection defaults **on** and is session-only.

Writable mapping is separate from this switch. There is no `/sandboxing mmap` subcommand or Bash `writableMmap` argument. Set the unmatched-path fallback with `/policy-defaults <mode> fs_mmap_paths` (built-in **ask_user**) and persist it with `/policy-defaults save`. See [filesystem mediation](#filesystem-mediation) and the [mmap engineering reference](transparent-mmap-feasibility.md).

## Network mediation

For agent workflows, address mappings, and troubleshooting, read [Working inside the harness](harness.md).

The Bash worker has a private network namespace. Its command and descendants are checked for DNS resolution and IPv4/IPv6 TCP/UDP flows to hostnames or literal IPs. With full inspection enabled, supported HTTP/1 and HTTP/2 requests over TCP also receive method and canonical-URL checks, including HTTPS. UDP payloads, including QUIC, receive flow checks, not HTTP method/path inspection.

Within one Bash call, a DNS hostname decision can cover later DNS, TCP, UDP, IPv4/IPv6, and all destination ports. Literal-IP flow decisions start at an exact address and port. Reusing a cached ALLOW revalidates its original authorizing operation against current policy; a covering DNS grant remains a DNS grant, not a new TCP/UDP prompt. This does not introduce comprehensive transport-specific denial precedence beneath that broader grant, nor revoke established flows.

The HTTP gateway observes canonical URLs, including queries, but current policy identity removes the scheme, query string, and fragment. Policy therefore cannot distinguish HTTP from HTTPS or distinguish requests only by query string.

### Synthetic DNS identity and freshness

Synthetic A/AAAA addresses retain their original requested hostname and address family for the entire Bash call. Applications may cache those tokens beyond an upstream DNS TTL without losing their hostname identity. Tokens are never reassigned to another hostname and are not valid across separate calls. A newer NODATA answer withdraws its address family; NXDOMAIN withdraws both families, without removing the retained identities. Older pending positive responses cannot resurrect a withdrawn binding. SERVFAIL and truncated replies are not treated as authoritative withdrawals.

Upstream bindings expire independently, using the minimum applicable CNAME-chain and address-RRset TTL, capped at 60 seconds. A new flow using an expired binding requires an authorized, coalesced refresh through the trusted resolver. Refresh failure, an unknown token, wrong family, expired/superseded binding, or cancelled approval fails closed: there is no stale-IP or literal-IP fallback. TTL zero is not stretched into a fresh one-second binding.

Freshness is rechecked after approval and UDP routing installation; waiting does not restart the upstream TTL. Admitted TCP connections pin their selected upstream address and logical identity. Synthetic UDP routing uses the approved full original flow tuple rather than a shared mutable hostname-address rule; existing conntrack flows retain their endpoint/reverse translation while new tuples can select refreshed addresses.

Per-call limits are 4,096 permanent identities, 64 addresses per answer set, 64 pending refreshes, 128 pending client DNS queries, 192 tracked query owners, and 4,096 synthetic UDP tuple reservations. Temporary withdrawal state is released when no issued identity or pending query needs it. An uncertain routing-update outcome remains accounted until exact removal succeeds or the namespace is torn down. Capacity errors fail explicitly rather than evicting or reassigning issued identities. These are owned-state bounds, not a bound on every kernel/network resource.

The deterministic admission tests model the five-second-answer/thirty-second-client-cache mismatch. `test/synthetic-dns-proxy.test.ts` exercises a disposable UDP resolver/proxy; prepared-host rotation and reverse-NAT cases are in `test/network.test.ts`. Real Java/Gradle behavior and kernel UDP rotation require controlled prepared-host verification; passing pure tests is not proof of those runtime properties. Run the host profile from a normal prepared Linux terminal, not inside another sandbox.

### Application-protocol admission

The TCP gateway recognizes supported protocol envelopes and evaluates their specific policy areas **in addition to transport admission**. A reused DNS/TCP allow does not satisfy these checks; destination ports alone do not identify a protocol.

| Protocol | Recognition and policy target | Additional check |
| --- | --- | --- |
| SSH | A bounded SSH identification line from the client or server, including supported server pre-identification lines; approved hostname/IP plus exact destination port | `web_ssh` |
| SMTP | A supported client greeting/command or an SMTP/ESMTP-bearing server greeting; approved hostname/IP plus exact destination port | `web_smtp` |
| ADB | A complete length-prefixed host smart-socket request; approved hostname/IP plus exact destination port | `web_adb` |
| WebSocket | A validated HTTP/1 upgrade handshake and canonical HTTP(S) URL | `web_websocket`, plus HTTP GET under full inspection |
| gRPC | Supported `application/grpc` and gRPC-Web media types; canonical HTTP(S) service/method URL, checked separately for each HTTP/2 stream or HTTP/1 request | `web_grpc`, plus HTTP method policy under full inspection |
| Database channels | PostgreSQL, MySQL/MariaDB, Redis, MongoDB; approved hostname/IP plus exact destination port | `web_postgres`, `web_mysql`, `web_redis`, `web_mongodb` respectively |
| Messaging channels | MQTT, AMQP, Kafka, NATS; approved hostname/IP plus exact destination port | `web_mqtt`, `web_amqp`, `web_kafka`, `web_nats` respectively |
| File/directory channels | FTP/FTPS control, SMB, NFS over TCP, LDAP; approved hostname/IP plus exact destination port | `web_ftp`, `web_smb`, `web_nfs`, `web_ldap` respectively |
| Mail retrieval channels | IMAP, POP3; approved hostname/IP plus exact destination port | `web_imap`, `web_pop3` respectively |

See [service protocol admission](network-protocols.md) for the supported wire versions, initial envelopes, and important FTP/NFS limitations. These grants authorize entire channels, not individual queries, keys, topics, shares, paths, directory operations, mailboxes, or authentication identities. A client-first channel sends only its bounded initial request after protocol approval, validates the upstream response envelope, and holds pipelined continuation until that confirmation. **The approved initial request itself can have effects.** Server-first channels withhold the identifying greeting and queued client bytes until approval. Subsequent operations and in-band TLS upgrades are opaque continuations; client-side certificate verification remains the client's responsibility for those upgrades. Initial envelopes larger than 65,539 bytes are unsupported and fail closed under full inspection.

SSH/SMTP grants authorize the **outer connection**, not individual remote commands, port forwards, recipients, or subsequent opaque bytes. This permits SSH encryption and SMTP STARTTLS continuations but does not verify the contents of those continuations or detect other protocols tunneled inside an authorized channel. End-to-end STARTTLS certificate verification remains the client's responsibility; implicit TLS intercepted by the gateway uses separately verified upstream TLS. Importing an SSH-agent socket supplies credential IPC, not SSH network authority.

ADB grants likewise authorize the **server channel**, including device selection, shell commands, installation, file transfer, forwarding, and later binary streams. They do not restrict individual services or devices. After `web_adb` approval, the gateway sends only the initial complete host request and validates the server's `OKAY` or framed `FAIL` response. It holds queued client bytes until `OKAY`; `FAIL` is returned without forwarding follow-up commands. Malformed, truncated, cancelled, and timed-out handshakes fail closed. Recognition uses the four-hex-digit byte length and host routing syntax, not port 5037. Host, host-usb/local, host-serial, and host-transport-id requests are recognized, including fragmented requests and transport selection followed by raw service data. This implements the [ADB client/server smart-socket protocol](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/docs/dev/overview.md), not the separate binary server/adbd transport or emulator console protocol. As with other channel grants, an ADB-compatible endpoint can carry arbitrary subsequent traffic.

A server-first or initially silent client may require an already-transport-approved upstream connection to inspect a greeting; implicit TLS can also require an upstream TLS handshake. A client-first SSH/SMTP identification is only a claim. After its protocol authorization, the gateway waits for the upstream greeting and requires it to identify the same protocol; contradictory or unconfirmed envelopes fail closed before relay. No client application bytes or server greeting are released until those checks complete. Classification is bounded and preserves fragmented input. Generic `220` replies are ambiguous (FTP also uses them); unsupported or inconclusive greetings fail closed under full inspection rather than being guessed from a port.

Inspected TLS negotiates HTTP/2 or HTTP/1.1, or classifies decrypted application bytes when ALPN is absent. Upstream connections retain the approved IP/port and verify the logical TLS identity; client headers and SNI do not select a new upstream address. WebSocket extensions are not negotiated. HTTP `CONNECT`, HTTP/2 extended WebSockets, and HTTP/1 `h2c` upgrades remain unsupported.

**Inspection off is explicitly a compatibility boundary, not comprehensive application-protocol enforcement.** Recognized plaintext SSH/SMTP/ADB, the service channels listed above, and supported plaintext HTTP protocol requests still receive their specific checks, but opaque end-to-end TLS and unrecognized plaintext can retain transport-only forwarding. Encrypted WebSocket/gRPC/SMTP/ADB therefore cannot be reliably captured in that mode. An allowed outer channel can also carry other applications. Namespace-local loopback flows receive transport checks but do not traverse the application gateway.

### Android devices and the host ADB server

See the [Android walkthrough](harness.md#android-and-emulator-walkthrough) for discovery, device selection, screenshots, UI interaction, and failure diagnosis.

Keep network inspection **on**. Each Bash call has private loopback, so a plain `adb devices` can start a separate server with no host devices. Reuse the user's running host server through the host gateway:

```bash
~/Android/Sdk/platform-tools/adb -H 10.0.2.2 -P 5037 devices -l
```

Use the installed SDK path and host ADB port; these defaults are examples. This route maps to the host's `127.0.0.1` and needs no externally listening ADB server. Approve `web_tcp` and `web_adb` for the exact endpoint, such as `10.0.2.2:5037`. A transport approval alone does not authorize ADB. Both areas use the normal scope, lifetime, user/model review, audit, and child-inheritance mechanisms. Existing saved defaults without `web_adb` use `ask_user`, including after reload.

Keep `-H` and `-P` on every ADB invocation; separate Bash calls do not share shell variables. Select the discovered device explicitly with `-s`. For example:

```bash
~/Android/Sdk/platform-tools/adb -H 10.0.2.2 -P 5037 \
  -s emulator-5554 exec-out screencap -p > /tmp/pixel-screen.png
```

The screenshot destination requires filesystem-write permission. Use `read` to view the PNG, and ADB's `shell input` and `uiautomator dump` for interaction and UI inspection. An empty device list from a sandbox-local server is not evidence that the host emulator is unavailable. Do not restart the user's server or expose it on all interfaces to solve namespace isolation.

[`web_search`](web-search.md) is different: it is a trusted extension operation using host-side HTTP. Its requests and redirects receive HTTP method/URL policy checks but do not traverse Bash's DNS/TCP/UDP gate.

### Archive tools versus manual commands

Root-only `archive_list` and `archive_fetch` check each actual URL and method within one tool-call policy scope before starting the HTTP timeout. GET uses `web_read`; POST list/download use **`web_write`** despite their read-only archive semantics. The API key remains host-side authentication, not policy context. Cache writes are trusted-extension bookkeeping; inspecting cached files with `read` still requires filesystem-read policy. These tools cannot upload or import/resume sessions.

`/server` status, login, logout, `upload [current|all]`, and `sync [on|off]` are user host-management commands, outside agent policy approval. Saved server configuration enables automatic current-family archival on graceful session shutdown; `/server logout` removes future request authorization. Archival has no startup backfill or periodic upload. Configuration sync is separate: one manual pass, or explicitly enabled nonblocking startup checks, sends only the approved saved items (including the persona and role libraries and web-search keys). Imported defaults and GLOBAL rules apply after reload, not by resetting live grants. See [Server archive and configuration sync](server.md) for scope and recovery.

## Policy areas and built-in defaults

| Policy area | Covers | Default |
| --- | --- | --- |
| `fs_read` | Filesystem reads | `allow` |
| `fs_write` | Filesystem writes and deletes | `ask_user` |
| `fs_mmap_paths` | Writeback of dirty shared mappings to a backing path | `ask_user` |
| `web_read` | HTTP access and GET | `allow` |
| `web_write` | POST, PUT, PATCH, DELETE, HEAD, OPTIONS | `ask_user` |
| `web_dns` | DNS | `ask_user` |
| `web_tcp` | Generic TCP | `ask_user` |
| `web_udp` | Generic UDP | `ask_user` |
| `web_ssh` | Recognized SSH connections | `ask_user` |
| `web_websocket` | Supported WebSocket upgrades | `ask_user` |
| `web_grpc` | Supported gRPC and gRPC-Web requests | `ask_user` |
| `web_smtp` | Recognized SMTP connections | `ask_user` |
| `web_adb` | Recognized ADB server channels | `ask_user` |
| `web_postgres`, `web_mysql`, `web_redis`, `web_mongodb` | Recognized database channels | `ask_user` |
| `web_mqtt`, `web_amqp`, `web_kafka`, `web_nats` | Recognized messaging channels | `ask_user` |
| `web_ftp`, `web_smb`, `web_nfs`, `web_ldap` | Recognized file/directory channels (see supported modes) | `ask_user` |
| `web_imap`, `web_pop3` | Recognized mail retrieval channels | `ask_user` |

Each area accepts one fallback:

- `allow` — allow unmatched operations;
- `deny` — reject unmatched operations;
- `ask_user` — open the interactive policy flow; or
- `ask_llm` — ask a separate structured policy-review model.

The `ask_llm` reviewer receives bounded operation and task context and only a structured decision tool. It can create `ONCE` or `SESSION` decisions, never durable policy. Missing, malformed, stale, cancelled, or timed-out reviews fail closed.

### Reviewer escalation and policy slips

For an unmatched operation routed to `ask_llm`, the reviewer can return **allow**, **deny**, or **ask the user**. Only an explicit, validated `ASK_USER` opens a human prompt. An error, timeout, or denial never becomes an escalation. A repeated submission invalidates the review, even if the first attempt failed validation. Reviews based on an ancestor's existing authority still only allow or deny.

The prompt shows the reviewer's question alongside the original operation. Choose a scope, decision, and lifetime. Both allow and deny require a reason (1–2,000 plain-text characters; synchronized rules also have a 4,096-byte UTF-8 limit). Tab still shows the full request. One-key allow/deny shortcuts are disabled for escalations. Cancelling fails closed without adding a rule or guidance. If a concurrent grant conflicts with a human denial, the pending operation is denied without replacing that grant.

- **Once** remains the default. It affects this tool call only and adds no guidance.
- **Once + guide this branch** makes the same once-only decision and records its explanation for future `ask_llm` reviews of this agent and its descendants. Type a reason or select and confirm a saved slip. For example, “Read issue fixtures for this repository; ask before contacting external services.”
- Ordinary session, local and synchronized lifetimes create **actual rules** with their usual reach and persistence, including the reason. They do not create sticky guidance.

Guidance is reviewer context, never a rule. The reviewer sees the original access, target, scope, decision and rationale. It must still decide each miss. When guidance is present, model decisions are limited to `ONCE`: a session decision would also install rules on ancestors. A fresh session, even a reload, starts without guidance. Releasing a principal removes its entries. If the session reaches 24 entries or lacks room for another full answer in a 32 KB budget, guidance is unavailable until space is freed. Existing entries are never silently dropped.

Use **`/policy` → Active guidance** to inspect and revoke individual entries. Revocation affects future reviews and invalidates outstanding model answers and pending escalations based on that entry. It does not undo decisions or effects already made.

**`/policy` → Create slip** saves a named rationale in `~/.pilot/policy-slips.json`. The library is local, not synchronized. Saving a slip never activates it. Editing or deleting it does not change previously confirmed explanations. A slip changed during confirmation must be selected afresh.

**Privacy:** session-only applicability does not imply secret storage. Reasons appear in approval logs and can reach the requesting agent. Active explanations are sent to the reviewer provider and can appear in saved or archived reviewer transcripts. Keep credentials out of reasons and slips.

## Configure defaults

Open the per-area settings picker in the interactive terminal TUI, or report current values in other modes:

```text
/policy-defaults
```

Choose an area, then confirm a fallback in its submenu. Confirmed selections take effect immediately for this session; **closing the picker does not roll them back**. The picker has explicit **Save defaults** and **Reload saved defaults** actions. Merely navigating or cancelling an unconfirmed submenu choice does not apply that choice.

Change one area or every area directly:

```text
/policy-defaults allow fs_read
/policy-defaults ask_user fs_write
/policy-defaults ask_user fs_mmap_paths
/policy-defaults ask_llm web_read
/policy-defaults deny web_tcp
/policy-defaults ask_user all
```

Persist the active values or reload the persisted values:

```text
/policy-defaults save
/policy-defaults reset
```

Changes affect this session until saved to `~/.pilot/policy-defaults.json`. `reset` reloads that file, or the built-in values if it is absent; it does not clear explicit rules. Defaults only govern unmatched operations, so changing a default does not override an existing denial.

If a saved file still contains the retired `fs_mmap` key, back it up and remove that key before restarting Pilot. Do not rename it: Pilot uses `ask_user` when `fs_mmap_paths` is absent. Reconfigure any different path fallback explicitly.

## Interactive approvals

A direct `ask_user` policy miss asks for:

1. a filesystem path scope or network scope;
2. allow or deny;
3. a lifetime; and
4. an optional reason when denying.

In the terminal, **Tab** opens the full command and request ancestry; **Up/Down** scroll that view and **Tab** returns. On select steps, **Right** allows once and **Left** denies once for the **exact requested target**, regardless of a broader highlighted scope. They finish only the current request. **PageDown/PageUp** are allow-once/deny-once aliases, not detail-view scrolling. **Enter** selects; **Escape** cancels with a once-only denial. Follow the displayed hints if keybindings are customized. RPC dialogs include request context as plain text.

Lifetimes are:

- **Once** — the current tool call;
- **This session** — the active root Pi session; and
- **Always on this computer** — persisted locally.

`fs_mmap_paths` approvals scope the target path, not the Bash starting directory. Legacy remembered working-directory grants do not authorize mapping any path under the new policy.

Network prompts also expose **Always synchronized** (`GLOBAL`). These decisions persist in the same local database and are eligible for [explicitly configured pi.server synchronization](server.md#saved-configuration-sync). Without a capable configured server and a manual sync or device opt-in, they remain local. Only GLOBAL rules synchronize; LOCAL, session, and once-only grants do not. Imported rules never overwrite a non-GLOBAL collision.

More-specific path and network scopes take precedence over broader scopes. Persisted rules live in `~/.pilot/pilot.sqlite`.

Only the literal hostname `localhost` has a portless all-port scope: `localhost:3000` covers one port, while `localhost` covers all ports. Explicit ports remain exact, path restrictions apply, and more-specific port rules take precedence. This does not alias `127.0.0.1`, `0.0.0.0`, or `::1` to `localhost`. Other hostname/IP scopes require matching ports; there is no `:*` syntax.

## Agent authority and approvals

Every agent is a separate policy principal. Policy-area capabilities selected at subagent spawn snapshot the parent's effective rules for those areas; omitting an area leaves it available for later policy requests, not permanently denied. MCP and delegation are separate hard grants that cannot be requested later. See [Subagent capabilities](subagents.md#capability-model).

When a child requests an operation it does not hold:

- a matching explicit denial is terminal;
- a covering allow held by an ancestor can authorize a bounded policy-review agent; or
- without ancestor authority, the root fallback selects allow, deny, user review, or model review.

A derived approval cannot exceed the ancestor's scope or lifetime. A broad derived allow preserves each recipient's effective narrower ancestry rules, including more-specific allow exceptions within denied subtrees. Recipient-owned rules remain in place; descendant-only denials are never promoted into ancestor policy. Copied rules cannot outlive the derived grant, and copied filesystem scopes retain their stored resolved pathnames rather than being resolved again during delegation. This also applies when a user approval selects a broader scope than the original target. Session grants are installed only along the requesting ancestry and do not leak to siblings.

## Approval waits and execution budgets

User and model approval waits—including ancestor-authority review and `ask_llm`—pause the requesting operation's Bash timeout, subagent turn budget, and finite codemode timeout where applicable. Each resumes with its previous remainder after its last pending approval; approvals do not reset budgets. Ordinary policy lookups do not pause them. Neither the [30-day subagent lifetime nor `subagent_status.waitSeconds`](subagents.md#turn-and-wait-budgets) pauses for approvals. A caller waiting in `subagent_status` does not inherit the selected jobs' approval pauses.

Approvals have their own independent deadlines:

- **User approval: 300 seconds per request**, starting when it enters the user approval route. Time queued behind other prompts and every scope, decision, lifetime, and reason step share this single budget. Opening a prompt or moving to another step does not restart it.
- **Model approval: 300 seconds per review**, including reviewer setup and prompting. Pausing the source does not pause this reviewer watchdog.

Expiry fails the pending operation closed and installs no policy grant. Late replies cannot authorize an expired request. Explicit cancellation and shutdown still work while execution budgets are paused. A queued request rechecks its own target, ancestry, context, and fallback before opening its prompt; an unrelated policy change does not invalidate it, while a newly covering deny or authority fails it closed. A covering decision from earlier queued work can resolve it without asking again.

This is execution-budget accounting, not suspension of the whole process. Other work can continue, and independent transport, application, subprocess, or server deadlines are not extended. In particular, a network request or a program's own timeout can still fail during an approval wait. Background descendants do not automatically pause their ancestors; see [Subagent turn and wait budgets](subagents.md#turn-and-wait-budgets).

### Finite codemode timeouts

A finite codemode `timeout_ms` is an approval-aware execution budget; output limits still apply. Omitting `timeout_ms` means no execution timeout.

The budget includes time queued for a worker and initialization; admission does not reset the remaining budget. Queueing itself is not a policy approval wait. Expiry requests worker interruption and cancels nested tools, but cancellation is cooperative: a worker or host operation may outlive the tool response, and completed effects are not undone.

Pi 1.5 defaults to two live codemode workers across all sessions in one Pi process, shared by root and child sessions. `PI_CODEMODE_MAX_WORKERS` accepts a positive integer to change the limit. A cancelled worker keeps its slot until it actually exits. At capacity, new scripts queue in arrival order instead of failing immediately.

Worker admission has an independent 60-second wait limit, including when `timeout_ms` is omitted or its execution budget is paused for an originating policy approval. A shorter finite execution budget or explicit cancellation can end the wait sooner. Expired or cancelled waiters do not start their scripts or nested tools.

A parent script waiting on a child still occupies a worker, so queuing does not eliminate dependency stalls when all workers are waiting on children that also need codemode. Prefer issuing subagent spawn/status tools outside a long-lived script when possible, or configure enough workers for the intended concurrent scripts. This is a worker limit, not a limit on the number of retained subagents.

## Audit logs

User, ancestor-authority, and `ask_llm` approval outcomes are appended as JSON lines under:

```text
~/.pilot/logs/<session-id>.log
```

Records include requester ancestry, operation, command/purpose, authority route, selected scope/lifetime, reason, and result. Escalated human decisions use the USER route and original request ID, with the reviewer question, whether guidance was added, and any selected slip name. The directory and files use user-only permissions, but their contents may be sensitive. They are approval logs, not a record of every allowed filesystem or network effect.

For a denial, inspect its reason and resolution source. A `SYSTEM` block can mean a configured fallback or a fail-closed runtime safeguard, not an OS permission error or an expired user approval. Diagnose that reason rather than retrying through another tool or assuming new approval will fix it.

## HTTPS inspection

Every session starts with full network inspection enabled. For supported clients, pi.lot:

1. creates a per-run CA and read-only trust artifacts;
2. terminates client TLS in the trusted gateway;
3. independently verifies the upstream certificate; and
4. evaluates each supported HTTP request before forwarding its headers/body. An initially silent client may already have caused a pinned transport/greeting probe, as described in [application-protocol admission](#application-protocol-admission).

Use `/sandboxing` for settings/status, or change the session setting directly:

```text
/sandboxing network-inspection off
/sandboxing network-inspection on
```

This affects new Bash calls, including subagent calls, not already-running traffic. See [session sandboxing settings](#session-sandboxing-settings).

With inspection off, HTTPS stays end-to-end. DNS and TCP hostname/port policy still applies, but encrypted method/path and application-protocol checks are unavailable. Recognized supported plaintext protocols still receive their checks. Use this compatibility mode for certificate-pinned clients, private trust stores, and unsupported TLS stacks only when that reduced visibility is acceptable; see [application-protocol admission](#application-protocol-admission).

## Host credential IPC

The worker inherits Pi's environment and sees ordinary credential files through filesystem policy. Selected host-service sockets are imported outside that gate. Configuration is loaded when the session runtime starts; restart or reload Pi after changing it.

Without `~/.pilot/credential-ipc.json`, the defaults are:

- filtered session D-Bus access to `org.freedesktop.secrets`, when Pi inherits `DBUS_SESSION_BUS_ADDRESS`; and
- a read-only mount of the socket named by `SSH_AUTH_SOCK`, when present.

### Common integrations — enable only when required

Keep only the integrations your workflow needs. Docker, GPG, Podman, and the system bus are **not enabled by default**.

| Integration | When needed | Configuration |
| --- | --- | --- |
| Secret Service (default) | Credential helpers that use a desktop keyring, such as GNOME Keyring or a compatible KWallet setup. | Keep `org.freedesktop.secrets` in `sessionBus.talk`. |
| SSH agent (default) | SSH or Git-over-SSH authentication using keys held by an existing agent. | Keep `"environment": "SSH_AUTH_SOCK"`. |
| GPG agent | GPG signing, including signed Git commits, using an existing host agent. | Add a socket with `"path"` set to the output of `gpgconf --list-dirs agent-socket` on the host. |
| Docker | Docker CLI, Compose, or tests that require a local Docker daemon. | Add `"path": "/var/run/docker.sock"`, or the Unix-socket path used by your Docker context. Rootless Docker commonly uses `${XDG_RUNTIME_DIR}/docker.sock`. |
| Rootless Podman API | Docker-compatible tools or remote clients using Podman's API; not needed merely to run the local Podman CLI. | Add `"path": "${XDG_RUNTIME_DIR}/podman/podman.sock"` when the host API socket is available. |
| System D-Bus | Tools that must talk to host system services, such as systemd or NetworkManager, over the system bus. | Add `"path": "/run/dbus/system_bus_socket"` only when that access is required. |

> [!WARNING]
> A read-only socket mount does **not** make its protocol read-only. Imported services can sign, access credentials, or perform host effects outside pi.lot policy. Container sockets can delegate broad host authority; raw system-bus access is not filtered by `sessionBus.talk`. See [Host credential IPC security](security.md#host-credential-ipc).

### Example: retain defaults and add Docker

`~/.pilot/credential-ipc.json` **replaces**, rather than merges with, the defaults. This example retains Secret Service and SSH-agent access and adds Docker; use it only when the workflow requires that authority.

```json
{
  "version": 1,
  "sessionBus": {
    "enabled": true,
    "talk": ["org.freedesktop.secrets"]
  },
  "unixSockets": [
    {
      "id": "ssh-agent",
      "environment": "SSH_AUTH_SOCK",
      "optional": true
    },
    {
      "id": "docker",
      "path": "/var/run/docker.sock",
      "optional": true
    }
  ]
}
```

### Configuration details

- Use `version: 1`, a `sessionBus` object, and a `unixSockets` array. Unknown fields are rejected.
- Each socket needs a unique `id` containing only letters, digits, `_`, or `-`, and exactly one of `environment` or `path`.
- `environment` names a variable inherited by Pi whose value is an absolute socket pathname, such as `SSH_AUTH_SOCK`. It is not a URI: do not use `DOCKER_HOST` when its value is `unix:///...`; configure that socket with `path` instead.
- `path` must resolve to an absolute pathname. Templates support only explicit `${VARIABLE}` expansion from Pi's environment, not `~`, `$VARIABLE`, or shell commands. An unset template variable is a configuration error even with `optional: true`.
- `optional` defaults to `true`: missing socket paths or an unset `environment` source are skipped. It does **not** make access conditional on a later approval; an available configured socket is imported. Permission errors and non-socket paths are still reported.
- A socket entry can use `enabled: false` to omit it, but it must still be valid, including any path-template expansion. Use `sessionBus.enabled: false` to disable the session-bus proxy. Prefer specific names in `sessionBus.talk` over broad wildcards.
- Passthrough does not start the host service or grant missing host permissions. For a non-default container socket, also point the client at it using its context or, for Docker-compatible clients, `DOCKER_HOST=unix:///absolute/socket/path`.

To disable all configured IPC passthrough explicitly:

```json
{
  "version": 1,
  "sessionBus": {"enabled": false, "talk": []},
  "unixSockets": []
}
```

Deleting the configuration file restores the defaults; it does not disable IPC.

## Boundaries

Policy mediation is not complete host isolation. MCP, imported host-service IPC, root codemode model calls, and server management/uploads have effects outside agent filesystem/network approval. Read [Security model and limitations](security.md) before relying on the boundary.
