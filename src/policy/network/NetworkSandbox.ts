import {readFileSync} from "node:fs";
import {mkdtemp, readFile, readlink, realpath, rm, writeFile} from "node:fs/promises";
import {isIP} from "node:net";
import {networkInterfaces} from "node:os";
import path from "node:path";
import {createInterface} from "node:readline";
import type {Readable} from "node:stream";
import {
  formatNetworkQueueVerdict,
  NetworkAddressFamily,
  NetworkDecision,
  NetworkOperation,
  parseNetworkQueueMessage,
} from "./network-queue-protocol.js";
import type {NetworkQueueEvent} from "./network-queue-protocol.js";
import {
  NetworkTargetKind,
} from "./NetworkPolicy.js";
import type {NetworkPolicyEvent} from "./NetworkPolicy.js";
import {
  SyntheticDnsLeaseTable,
  SyntheticDnsProxy,
} from "./SyntheticDnsProxy.js";
import {NetworkFlowAdmission, syntheticUdpMapUpdate} from "./NetworkFlowAdmission.js";
import type {HttpRequestAuthorizer} from "./HttpRequestBroker.js";
import type {NetworkProtocolAuthorizer} from "./NetworkProtocol.js";
import {TcpGatewayBroker} from "./TcpGatewayBroker.js";
import type {TcpGatewayApproval} from "./TcpGatewayBroker.js";
import {TlsCertificateAuthority} from "./TlsCertificateAuthority.js";
import {ClientTrust} from "./trust/ClientTrust.js";
import {
  prepareHostCredentialIpc,
} from "./ipc/HostCredentialIpc.js";
import type {HostCredentialIpcOptions} from "./ipc/HostCredentialIpc.js";
import {
  applyWorkerResourceEnvironment,
  workerBindMountArguments,
} from "./worker/WorkerRuntimeResource.js";
import type {WorkerBindMount, WorkerRuntimeResource} from "./worker/WorkerRuntimeResource.js";
import type {KernelSearchMount} from "../path/native/KernelSearch.js";
import {resolveNativeExecutable} from "../../runtime/NativeExecutable.js";
import {ManagedChildProcess} from "../../runtime/ManagedChildProcess.js";
import {ApprovalWaitScope} from "../../runtime/ApprovalWaitScope.js";

export {
  NetworkAddressFamily,
  NetworkDecision,
  NetworkOperation,
  parseNetworkQueueMessage,
} from "./network-queue-protocol.js";
export {
  NetworkDecisionCoordinator,
  NetworkPolicyProjector,
  NetworkTargetKind,
} from "./NetworkPolicy.js";
export type {
  NetworkEndpoint,
  NetworkQueueEvent,
  NetworkQueueMessage,
  NetworkTransport,
} from "./network-queue-protocol.js";
export type {HttpRequestEvent, HttpRequestAuthorizer} from "./HttpRequestBroker.js";
export type {
  NetworkHostnameFlowTarget,
  NetworkHostnameResolutionTarget,
  NetworkIpTarget,
  NetworkLocalhostTarget,
  NetworkPolicyEvent,
  NetworkPolicyGranularity,
  NetworkPolicyScope,
  NetworkPolicyTarget,
} from "./NetworkPolicy.js";

const BWRAP_PATH = "/usr/bin/bwrap";
const IP_PATH = "/usr/bin/ip";
const NFT_PATH = "/usr/sbin/nft";
const NSENTER_PATH = "/usr/bin/nsenter";
const SLIRP4NETNS_PATH = "/usr/bin/slirp4netns";
const SYSCTL_PATH = "/usr/sbin/sysctl";
const UNSHARE_PATH = "/usr/bin/unshare";
const MAX_DIAGNOSTIC_CHARS = 8_192;

const GATEWAY_LINK = "pi-gate0";
const WORKER_LINK = "pi-work0";
const GATEWAY_IPV4 = "10.200.0.1";
const GATEWAY_IPV4_CIDR = `${GATEWAY_IPV4}/30`;
const WORKER_IPV4_CIDR = "10.200.0.2/30";
const GATEWAY_IPV6 = "fd42:7069::1";
const GATEWAY_IPV6_CIDR = `${GATEWAY_IPV6}/64`;
const WORKER_IPV6_CIDR = "fd42:7069::2/64";
const POLICY_ROUTE_TABLE = "100";

const ALLOW_MARK = "0x50490001";
const DENY_MARK = "0x50490002";
const PENDING_MARK = "0x50490003";
const DNS_ALLOW_MARK = "0x50490004";
const DNS_DENY_MARK = "0x50490005";
const TCP_GATEWAY_MARK = "0x50490006";

export type NetworkRunOptions = {
  command: string[];
  cwd: string;
  mediatedHostRoot?: string;
  kernelSearch?: KernelSearchMount;
  timeoutRemainingMs?: number;
  env?: NodeJS.ProcessEnv;
  dnsUpstream?: {address: string; port: number};
  additionalUpstreamCa?: string;
  hostCredentialIpc?: HostCredentialIpcOptions;
  globalIpv6Available?: boolean;
  signal?: AbortSignal;
  timeoutSeconds?: number;
  approvalWaitScope?: ApprovalWaitScope;
  onStdout?: (data: Buffer) => void;
  onStderr?: (data: Buffer) => void;
  onDecisionError?: (error: unknown) => void;
  onNetworkError?: (error: unknown) => void;
  onIpcError?: (error: unknown) => void;
  authorizeHttpRequest?: HttpRequestAuthorizer;
  authorizeProtocol?: NetworkProtocolAuthorizer;
  decide: (event: NetworkPolicyEvent, signal: AbortSignal) => NetworkDecision | Promise<NetworkDecision>;
};

export type NetworkRunResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
};

type BubblewrapStatus = {
  "child-pid": number;
  "mnt-namespace": number;
  "net-namespace"?: number;
  "pid-namespace"?: number;
};

export async function runNetworkSandboxedCommand(options: NetworkRunOptions): Promise<NetworkRunResult> {
  if (options.command.length === 0) throw new Error("network sandbox command is required");
  if (
    options.timeoutSeconds !== undefined
    && (!Number.isFinite(options.timeoutSeconds) || options.timeoutSeconds <= 0)
  ) {
    throw new Error("timeout must be a positive finite number of seconds");
  }
  if (options.signal?.aborted) throw new Error("aborted");
  const [cwd, mediatedHostRoot, authority] = await Promise.all([
    realpath(options.cwd),
    realpath(options.mediatedHostRoot ?? "/"),
    options.authorizeHttpRequest ? TlsCertificateAuthority.create() : undefined,
  ]);
  if (options.signal?.aborted) throw new Error("aborted");
  return new NetworkSandboxRunner(options, authority).run(cwd, mediatedHostRoot);
}

class NetworkSandboxRunner {
  private readonly options: NetworkRunOptions;
  private readonly decisionAbort = new AbortController();
  private readonly namespaceCommands = new Set<ManagedChildProcess>();

  private outerProcess: ManagedChildProcess | undefined;
  private outerExit: Promise<NetworkRunResult> | undefined;
  private startupStderr: string | undefined = "";
  private workerNamespacePid: number | undefined;
  private queueHelper: ManagedChildProcess | undefined;
  private queueLines: ReturnType<typeof createInterface> | undefined;
  private queueReady = false;
  private pendingEvent = false;
  private lastSequence = 0;
  private readonly dnsLeases: SyntheticDnsLeaseTable;
  private readonly flowAdmission: NetworkFlowAdmission;
  private dnsProxy: SyntheticDnsProxy | undefined;
  private readonly tlsCertificateAuthority: TlsCertificateAuthority | undefined;
  private readonly tcpBroker: TcpGatewayBroker;
  private tcpIngress: ManagedChildProcess | undefined;
  private tcpIngressLines: ReturnType<typeof createInterface> | undefined;
  private slirp: ManagedChildProcess | undefined;
  private fatalError: unknown;
  private stopping = false;
  private aborted = false;
  private timedOut = false;
  private timeout: {dispose(): void} | undefined;
  private onAbort: (() => void) | undefined;
  private temporaryDirectory: string | undefined;
  private resolverFile: string | undefined;
  private resolverDestination: string | undefined;
  private nsswitchFile: string | undefined;
  private nsswitchDestination: string | undefined;
  private workerResources: WorkerRuntimeResource[] = [];

  constructor(options: NetworkRunOptions, authority: TlsCertificateAuthority | undefined) {
    this.options = options;
    this.dnsLeases = new SyntheticDnsLeaseTable({
      refresh: (hostname, family, signal) => {
        if (!this.dnsProxy) throw new Error("synthetic DNS proxy is unavailable");
        return this.dnsProxy.resolve(hostname, family, signal);
      },
    });
    this.flowAdmission = new NetworkFlowAdmission({
      leases: this.dnsLeases,
      decide: options.decide,
      updateUdp: (flow, binding, replace) => this.runWorkerNft(syntheticUdpMapUpdate(flow, binding, replace)),
      clearUdp: () => this.runWorkerNft(
        "flush map inet pi_network synthetic_udp4\nflush map inet pi_network synthetic_udp6\n",
        "cleanup",
      ),
      approveTcp: (event) => this.tcpBroker.approve(this.tcpGatewayApproval(event)),
    });
    this.tlsCertificateAuthority = authority;
    this.tcpBroker = new TcpGatewayBroker({
      authorizeHttpRequest: options.authorizeHttpRequest,
      authorizeProtocol: options.authorizeProtocol,
      certificateAuthority: this.tlsCertificateAuthority,
      additionalUpstreamCa: options.additionalUpstreamCa,
      onError: (error) => this.reportNetworkError(error),
      onFatalError: (error) => this.fail(error),
    });
  }

  async run(cwd: string, mediatedHostRoot: string): Promise<NetworkRunResult> {
    try {
      await this.prepareRuntimeFiles();
      if (this.options.signal?.aborted) throw new Error("aborted");
      if (this.fatalError) throw this.fatalError;
      this.startOuterProcess(cwd, mediatedHostRoot);
      this.installCancellation();
      const status = await this.waitForBubblewrapStatus();
      this.workerNamespacePid = status["child-pid"];
      await this.completeSetupStep(this.configureNamespaceTopology(), "network namespace topology setup");
      await this.completeSetupStep(
        this.runWorkerNft(baseRuleset(this.dnsProxyPort(), this.tcpBroker.port)),
        "worker nftables setup",
      );
      const tcpIngressPort = await this.completeSetupStep(this.startTcpIngress(), "TCP gateway ingress readiness");
      await this.completeSetupStep(this.configureGateway(tcpIngressPort), "gateway setup");
      await this.completeSetupStep(this.startQueueHelper(), "network queue helper readiness");
      await this.startSlirp();
      await this.waitForIpv6Ready();
      await this.unblockWorker();

      const outerExit = this.outerExit;
      if (!outerExit) throw new Error("network sandbox exit monitor is unavailable");
      const result = await outerExit;
      if (this.aborted || this.options.signal?.aborted) throw new Error("aborted");
      if (this.timedOut) throw new Error(`timeout:${this.options.timeoutSeconds}`);
      if (this.fatalError) throw this.fatalError;
      return result;
    } catch (error) {
      // Startup waits can fail before the terminated outer process reports its exit.
      if (this.aborted || this.options.signal?.aborted) throw new Error("aborted");
      if (this.timedOut) throw new Error(`timeout:${this.options.timeoutSeconds}`);
      throw error;
    } finally {
      await this.cleanup();
    }
  }

  private async prepareRuntimeFiles(): Promise<void> {
    const temporaryDirectory = await mkdtemp(path.join("/var/tmp", "pilot-network-"));
    this.temporaryDirectory = temporaryDirectory;
    this.resolverFile = path.join(temporaryDirectory, "resolv.conf");
    this.nsswitchFile = path.join(temporaryDirectory, "nsswitch.conf");
    if (this.options.hostCredentialIpc) {
      const credentialResources = await prepareHostCredentialIpc({
        runtimeDirectory: temporaryDirectory,
        environment: this.options.env ?? process.env,
        ipc: this.options.hostCredentialIpc,
        onError: this.options.onIpcError,
        onFatalError: (error) => this.fail(error),
      });
      this.workerResources.push(...credentialResources);
    }
    const managedTrust = this.tlsCertificateAuthority !== undefined || this.options.additionalUpstreamCa !== undefined;
    const [hostNsswitch, hostResolver, resolverDestination, nsswitchDestination, clientTrust] = await Promise.all([
      readFile("/etc/nsswitch.conf", "utf8"),
      readFile("/etc/resolv.conf", "utf8"),
      realpath("/etc/resolv.conf"),
      realpath("/etc/nsswitch.conf"),
      managedTrust
        ? ClientTrust.create({
          runtimeDirectory: temporaryDirectory,
          environment: this.options.env,
          additionalCa: this.options.additionalUpstreamCa,
          interceptionCa: this.tlsCertificateAuthority?.certificatePem,
        })
        : Promise.resolve(undefined),
    ]);
    this.resolverDestination = resolverDestination;
    this.nsswitchDestination = nsswitchDestination;
    if (clientTrust) this.workerResources.push(clientTrust);
    const hostsEntry = /^\s*hosts\s*:.*$/m;
    const workerNsswitch = hostsEntry.test(hostNsswitch)
      ? hostNsswitch.replace(hostsEntry, "hosts:      files myhostname dns")
      : `${hostNsswitch.trimEnd()}\nhosts:      files myhostname dns\n`;
    await Promise.all([
      writeFile(
        this.resolverFile,
        "nameserver 10.0.2.3\nnameserver fd00::3\noptions edns0\n",
        {mode: 0o400},
      ),
      writeFile(this.nsswitchFile, workerNsswitch, {mode: 0o400}),
    ]);

    this.dnsProxy = new SyntheticDnsProxy({
      upstreamAddress: this.options.dnsUpstream?.address ?? parseUpstreamDnsAddress(hostResolver),
      upstreamPort: this.options.dnsUpstream?.port,
      leases: this.dnsLeases,
      globalIpv6Available: this.options.globalIpv6Available ?? hostHasGlobalIpv6Connectivity(),
      onError: (error) => this.reportNetworkError(error),
      onFatalError: (error) => this.fail(error),
    });
    await Promise.all([
      this.dnsProxy.start(),
      this.tcpBroker.start(),
    ]);
  }

  private startOuterProcess(cwd: string, mediatedHostRoot: string): void {
    if (
      !this.resolverFile
      || !this.resolverDestination
      || !this.nsswitchFile
      || !this.nsswitchDestination
    ) {
      throw new Error("network sandbox runtime configuration is not available");
    }
    const workerMounts: WorkerBindMount[] = [
      {source: this.resolverFile, destination: this.resolverDestination, readOnly: true},
      {source: this.nsswitchFile, destination: this.nsswitchDestination, readOnly: true},
      ...this.workerResources.flatMap((resource) => resource.mounts()),
    ];
    const search = this.options.kernelSearch?.(workerMounts);
    if (search) workerMounts.push(search);
    const bwrapArguments = [
      "--unshare-net",
      "--unshare-pid",
      "--bind", mediatedHostRoot, "/",
      "--proc", "/proc",
      // Host /dev also exposes shared memory, PTYs, and pathname sockets outside FUSE.
      "--dev", "/dev",
      ...workerBindMountArguments(workerMounts),
      "--cap-drop", "ALL",
      "--die-with-parent",
      "--new-session",
      "--chdir", cwd,
      "--json-status-fd", "3",
      "--block-fd", "4",
      "--",
      ...this.options.command,
    ];

    const child = ManagedChildProcess.spawn({
      name: "network sandbox worker",
      command: resolveNativeExecutable("pi-exec-clean-native"),
      arguments: [
        "4",
        UNSHARE_PATH,
        "--user", "--map-current-user", "--net", "--",
        BWRAP_PATH,
        ...bwrapArguments,
      ],
      spawnOptions: {
        cwd,
        env: this.workerEnvironment(),
        detached: true,
        stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
      },
      terminateProcessGroup: true,
      onFailure: (error) => this.fail(error),
    });

    this.outerProcess = child;
    child.stdout?.on("data", (data: Buffer) => this.options.onStdout?.(data));
    child.stderr?.on("data", (data: Buffer) => {
      if (this.startupStderr !== undefined) this.startupStderr = diagnosticTail(this.startupStderr, data);
      this.options.onStderr?.(data);
    });
    this.outerExit = child.wait();
  }

  private workerEnvironment(): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {
      ...(this.options.env ?? process.env),
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "/bin/false",
      GIT_CREDENTIAL_INTERACTIVE: "never",
      GCM_INTERACTIVE: "Never",
      GH_PROMPT_DISABLED: "1",
      SSH_ASKPASS: "/bin/false",
      SSH_ASKPASS_REQUIRE: "never",
    };
    return applyWorkerResourceEnvironment(environment, this.workerResources);
  }

  private async waitForBubblewrapStatus(): Promise<BubblewrapStatus> {
    const statusStream = this.outerProcess?.readable(3);
    if (!statusStream || !this.outerExit) throw new Error("bubblewrap status pipe was not created");

    const status = await Promise.race([
      readJsonLine(statusStream),
      this.outerExit.then((result) => {
        throw new Error(`network sandbox exited before namespace setup: ${formatExit(result)}`);
      }),
    ]);
    if (!isBubblewrapStatus(status)) throw new Error("bubblewrap returned invalid namespace status");
    return status;
  }

  private async completeSetupStep<T>(step: Promise<T>, description: string): Promise<T> {
    if (!this.outerExit) throw new Error("network sandbox exit monitor is unavailable");
    return Promise.race([
      step,
      this.outerExit.then((result) => {
        const detail = this.startupStderr?.trim();
        throw new Error(
          `network sandbox exited during ${description}: ${formatExit(result)}${detail ? `: ${detail}` : ""}`,
        );
      }),
    ]);
  }

  private async runIpBatch(
    namespacePid: number,
    description: string,
    commands: readonly string[],
    family?: "-4" | "-6",
  ): Promise<void> {
    // ip selects the family for the whole batch. Without -force it stops on
    // the first failed line and the worker stays blocked on its startup fd.
    await this.runNamespaceCommand(
      namespacePid,
      IP_PATH,
      family ? [family, "-batch", "-"] : ["-batch", "-"],
      description,
      `${commands.join("\n")}\n`,
    );
  }

  private async configureNamespaceTopology(): Promise<void> {
    const gatewayPid = this.gatewayPid();
    const workerPid = this.workerPid();
    await this.runIpBatch(gatewayPid, "configure gateway links and IPv4 address", [
      `link add ${GATEWAY_LINK} type veth peer name ${WORKER_LINK} netns ${workerPid}`,
      "link set lo up",
      `address add ${GATEWAY_IPV4_CIDR} dev ${GATEWAY_LINK}`,
    ]);
    await this.runNamespaceCommand(
      gatewayPid,
      IP_PATH,
      ["-6", "address", "add", GATEWAY_IPV6_CIDR, "dev", GATEWAY_LINK, "nodad"],
      "configure gateway IPv6 address",
    );
    await this.runNamespaceCommand(
      gatewayPid,
      IP_PATH,
      ["link", "set", GATEWAY_LINK, "up"],
      "enable gateway link",
    );

    await this.runIpBatch(workerPid, "configure worker loopback and IPv4 address", [
      "link set lo up",
      `address add ${WORKER_IPV4_CIDR} dev ${WORKER_LINK}`,
    ]);
    await this.runNamespaceCommand(
      workerPid,
      IP_PATH,
      ["-6", "address", "add", WORKER_IPV6_CIDR, "dev", WORKER_LINK, "nodad"],
      "configure worker IPv6 address",
    );
    await this.runIpBatch(workerPid, "enable worker link and configure IPv4 route", [
      `link set ${WORKER_LINK} up`,
      `route add default via ${GATEWAY_IPV4} dev ${WORKER_LINK}`,
    ]);
    await this.runNamespaceCommand(
      workerPid,
      IP_PATH,
      ["-6", "route", "add", "default", "via", GATEWAY_IPV6, "dev", WORKER_LINK],
      "configure worker IPv6 route",
    );
  }

  private async configureGateway(tcpIngressPort: number): Promise<void> {
    await this.runNamespaceCommand(
      this.gatewayPid(),
      SYSCTL_PATH,
      [
        "-q",
        "-w",
        "net.ipv4.ip_forward=1",
        // TPROXY's mark selects a local route only in the forward direction.
        // Including it in reverse-path validation makes worker sources look local
        // and drops IPv4 SYNs as martians. Override inherited settings only here.
        "net.ipv4.conf.all.src_valid_mark=0",
        `net.ipv4.conf.${GATEWAY_LINK}.src_valid_mark=0`,
        "net.ipv6.conf.all.forwarding=1",
        "net.ipv6.conf.all.accept_ra=2",
        "net.ipv6.conf.default.accept_ra=2",
        "net.ipv6.conf.all.accept_dad=0",
        "net.ipv6.conf.default.accept_dad=0",
      ],
      "enable gateway forwarding",
    );
    const policyRule = `rule add priority 100 fwmark ${TCP_GATEWAY_MARK} table ${POLICY_ROUTE_TABLE}`;
    await this.runIpBatch(this.gatewayPid(), "configure gateway IPv4 policy routing", [
      policyRule,
      `route add local 0.0.0.0/0 dev lo table ${POLICY_ROUTE_TABLE}`,
    ], "-4");
    await this.runIpBatch(this.gatewayPid(), "configure gateway IPv6 policy routing", [
      policyRule,
      `route add local ::/0 dev lo table ${POLICY_ROUTE_TABLE}`,
    ], "-6");
    await this.runGatewayNft(gatewayRuleset(tcpIngressPort));
  }

  private async startTcpIngress(): Promise<number> {
    let readyPort: number | undefined;
    let resolveReady!: (port: number) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<number>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const failHelper = (error: Error) => {
      rejectReady(error);
      this.fail(error);
    };
    const child = ManagedChildProcess.spawn({
      name: "TCP gateway ingress",
      command: NSENTER_PATH,
      arguments: [
        ...this.namespaceArguments(this.gatewayPid()),
        resolveNativeExecutable("pi-tcp-gateway-native"),
        "10.0.2.2",
        String(this.tcpBroker.port),
      ],
      spawnOptions: {stdio: ["ignore", "pipe", "pipe"]},
      onFailure: failHelper,
    });
    this.tcpIngress = child;

    let stderr = "";
    child.stderr?.on("data", (data: Buffer) => {
      stderr = diagnosticTail(stderr, data);
    });
    void child.waitForExit().then(({exitCode, signal}) => {
      if (this.stopping || this.aborted || this.timedOut || child.failure) return;
      failHelper(new Error(
        `TCP gateway ingress exited unexpectedly: ${formatExit({exitCode, signal})}${stderr ? `: ${stderr.trim()}` : ""}`,
      ));
    });

    const stdout = child.stdout;
    if (!stdout) throw new Error("TCP gateway ingress stdout was not created");
    this.tcpIngressLines = createInterface({input: stdout});
    this.tcpIngressLines.on("line", (line) => {
      try {
        if (readyPort !== undefined) throw new Error("TCP gateway ingress sent unexpected output after readiness");
        readyPort = parseTcpIngressReady(line);
        resolveReady(readyPort);
      } catch (error) {
        failHelper(error instanceof Error ? error : new Error(String(error)));
      }
    });

    return ready;
  }

  private async startQueueHelper(): Promise<void> {
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    const failHelper = (error: Error) => {
      rejectReady(error);
      this.fail(error);
    };
    const child = ManagedChildProcess.spawn({
      name: "network queue helper",
      command: NSENTER_PATH,
      arguments: [
        ...this.namespaceArguments(this.workerPid()),
        resolveNativeExecutable("pi-network-queue-native"),
      ],
      spawnOptions: {stdio: ["pipe", "pipe", "pipe"]},
      onFailure: failHelper,
    });
    this.queueHelper = child;

    let stderr = "";
    child.stderr?.on("data", (data: Buffer) => {
      stderr = diagnosticTail(stderr, data);
    });
    void child.waitForExit().then(({exitCode, signal}) => {
      if (this.stopping || this.aborted || this.timedOut || child.failure) return;
      failHelper(new Error(
        `network queue helper exited unexpectedly: ${formatExit({exitCode, signal})}${stderr ? `: ${stderr.trim()}` : ""}`,
      ));
    });

    if (!child.writable(0)) throw new Error("network queue helper stdin was not created");
    const stdout = child.stdout;
    if (!stdout) throw new Error("network queue helper stdout was not created");
    this.queueLines = createInterface({input: stdout});
    this.queueLines.on("line", (line) => {
      try {
        const message = parseNetworkQueueMessage(line);
        if (message.type === "READY") {
          if (this.queueReady) throw new Error("network queue helper sent duplicate readiness");
          this.queueReady = true;
          resolveReady();
          return;
        }
        if (!this.queueReady) throw new Error("network queue helper sent an event before readiness");
        this.onQueueEvent(message.event);
      } catch (error) {
        failHelper(error instanceof Error ? error : new Error(String(error)));
      }
    });

    await ready;
  }

  private async startSlirp(): Promise<void> {
    const child = ManagedChildProcess.spawn({
      name: "slirp4netns",
      command: SLIRP4NETNS_PATH,
      arguments: [
        "--configure",
        "--enable-ipv6",
        "--disable-dns",
        "--ready-fd=3",
        "--exit-fd=4",
        String(this.gatewayPid()),
        "tap0",
      ],
      spawnOptions: {stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"]},
      onFailure: (error) => this.fail(error),
    });
    this.slirp = child;

    let stderr = "";
    child.stderr?.on("data", (data: Buffer) => {
      stderr = diagnosticTail(stderr, data);
    });
    void child.waitForExit().then(({exitCode, signal}) => {
      if (!this.stopping && !this.aborted && !this.timedOut && !child.failure) {
        this.fail(new Error(`slirp4netns exited unexpectedly: ${formatExit({exitCode, signal})}${stderr ? `: ${stderr.trim()}` : ""}`));
      }
    });

    const ready = child.readable(3);
    if (!ready) throw new Error("slirp4netns ready pipe was not created");
    await Promise.race([
      waitForData(ready).catch(async (error: unknown) => {
        // The ready pipe can reach EOF before the process close event (including
        // on ENOENT). Let the exit branch report its status and drained stderr
        // instead of hiding the cause behind a generic stream error. Bound this
        // wait because a broken helper can close fd3 without exiting.
        await child.settle();
        if (child.failure) throw child.failure;
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `slirp4netns readiness failed: ${detail}${stderr ? `: ${stderr.trim()}` : ""}`,
          {cause: error},
        );
      }),
      child.wait().then((result) => {
        throw new Error(`slirp4netns exited before becoming ready: ${formatExit(result)}${stderr ? `: ${stderr.trim()}` : ""}`);
      }),
    ]);
  }

  private async unblockWorker(): Promise<void> {
    const worker = this.outerProcess;
    if (!worker?.writable(4)) throw new Error("bubblewrap block pipe was not created");
    // From here stderr belongs to the command. Forward it without copying
    // potentially unbounded output into sandbox diagnostics.
    this.startupStderr = undefined;
    await worker.write(4, Buffer.from([1]));
    worker.end(4);
  }

  private onQueueEvent(event: NetworkQueueEvent): void {
    if (this.pendingEvent) {
      this.fail(new Error("network queue helper sent concurrent policy events"));
      return;
    }
    if (event.sequence !== this.lastSequence + 1) {
      this.fail(new Error(`network queue helper sent unexpected sequence ${event.sequence}`));
      return;
    }

    this.lastSequence = event.sequence;
    this.pendingEvent = true;
    void this.resolveAttempt(event).then(
      () => {
        this.pendingEvent = false;
      },
      (error) => {
        this.pendingEvent = false;
        this.fail(error);
      },
    );
  }

  private async resolveAttempt(queueEvent: NetworkQueueEvent): Promise<void> {
    let decision = NetworkDecision.DENY;
    try {
      decision = await this.flowAdmission.admit(queueEvent, this.decisionAbort.signal);
    } catch (error) {
      this.reportDecisionError(error);
    }

    if (this.stopping || this.decisionAbort.signal.aborted) return;
    const helper = this.queueHelper;
    if (!helper?.writable(0)) throw new Error("network queue helper verdict stream is unavailable");
    await helper.write(0, formatNetworkQueueVerdict(queueEvent.sequence, decision));
  }

  private tcpGatewayApproval(
    event: Extract<NetworkPolicyEvent, {operation: NetworkOperation.TCP_CONNECT}>,
  ): TcpGatewayApproval {
    const destination = event.destination;
    return {
      family: event.family,
      source: event.source,
      destination,
      upstream: {
        address: hostAddressForGateway(event.target.address),
        port: event.target.port,
      },
      hostname: event.target.kind === NetworkTargetKind.HOSTNAME
        ? event.target.hostname
        : undefined,
    };
  }

  private reportDecisionError(error: unknown): void {
    try {
      this.options.onDecisionError?.(error);
    } catch {
      // Error reporting must not turn a denied flow into an allowed one.
    }
  }

  private reportNetworkError(error: unknown): void {
    try {
      (this.options.onNetworkError ?? this.options.onDecisionError)?.(error);
    } catch {
      // Error reporting must not affect the failed network operation.
    }
  }

  private async waitForIpv6Ready(): Promise<void> {
    let lastError: unknown;
    for (let attempt = 0; attempt < 300; attempt++) {
      try {
        const addresses = await this.runNamespaceCommand(
          this.gatewayPid(),
          IP_PATH,
          ["-6", "-o", "address", "show", "dev", "tap0", "scope", "global"],
          "IPv6 readiness check",
        );
        if (addresses.includes(" inet6 fd00:") && !addresses.includes(" tentative ")) return;
      } catch (error) {
        if (
          this.aborted
          || this.timedOut
          || this.fatalError
          || !(error instanceof Error)
          || !error.message.includes('Device "tap0" does not exist')
        ) {
          throw error;
        }
        lastError = error;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
    throw new Error(`slirp4netns did not configure IPv6 before the worker startup deadline${detail}`);
  }

  private dnsProxyPort(): number {
    if (!this.dnsProxy) throw new Error("synthetic DNS proxy is unavailable");
    return this.dnsProxy.port;
  }

  private async runWorkerNft(input: string, phase: "active" | "cleanup" = "active"): Promise<void> {
    await this.runNamespaceCommand(
      this.workerPid(),
      NFT_PATH,
      ["-f", "-"],
      "worker nftables configuration",
      input,
      phase,
    );
  }

  private async runGatewayNft(input: string): Promise<void> {
    await this.runNamespaceCommand(
      this.gatewayPid(),
      NFT_PATH,
      ["-f", "-"],
      "gateway nftables configuration",
      input,
    );
  }

  private async runNamespaceCommand(
    namespacePid: number,
    executable: string,
    arguments_: string[],
    description: string,
    input?: string,
    phase: "active" | "cleanup" = "active",
  ): Promise<string> {
    if (phase === "active") this.decisionAbort.signal.throwIfAborted();
    const child = ManagedChildProcess.spawn({
      name: description,
      command: NSENTER_PATH,
      arguments: [
        ...this.namespaceArguments(namespacePid),
        executable,
        ...arguments_,
      ],
      spawnOptions: {stdio: ["pipe", "pipe", "pipe"]},
      onFailure: (error) => this.fail(error),
    });
    // The outer process can exit while a setup batch is still running.
    // Retain ownership until the helper's stdio and process have closed.
    this.namespaceCommands.add(child);
    void child.waitForExit().then(() => this.namespaceCommands.delete(child));

    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr?.on("data", (data: Buffer) => {
      stderr = diagnosticTail(stderr, data);
    });
    // Both ip and nft accept an empty stdin as an empty batch. Require
    // successful delivery of the configuration as well as a clean exit.
    if (input !== undefined) {
      try {
        await child.write(0, input);
      } catch (error) {
        child.terminate();
        await child.waitForExit();
        throw error;
      }
    }
    child.end(0);

    const result = await child.wait();
    if (phase === "active") this.decisionAbort.signal.throwIfAborted();
    if (result.exitCode !== 0 || result.signal) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const detail = stderr.trim() || stdout.trim();
      const outerDetail = this.startupStderr?.trim();
      const namespaces = await this.namespaceDiagnostics(namespacePid);
      throw new Error(
        `${description} failed: ${formatExit(result)}`
        + `${detail ? `: ${detail}` : ""}`
        + `${outerDetail ? `; worker: ${outerDetail}` : ""}`
        + `\nNamespace diagnostics: ${namespaces}`,
      );
    }
    return stdout;
  }

  private installCancellation(): void {
    this.onAbort = () => {
      this.aborted = true;
      this.decisionAbort.abort();
      this.terminate();
    };
    this.options.signal?.addEventListener("abort", this.onAbort, {once: true});
    if (this.options.signal?.aborted) this.onAbort();

    if (this.options.timeoutSeconds !== undefined) {
      const scope = this.options.approvalWaitScope ?? ApprovalWaitScope.current() ?? new ApprovalWaitScope();
      this.timeout = scope.setTimeout(() => {
        this.timedOut = true;
        this.decisionAbort.abort();
        this.terminate();
      }, this.options.timeoutRemainingMs ?? this.options.timeoutSeconds * 1000);
    }
  }

  private fail(error: unknown): void {
    if (this.stopping || this.fatalError) return;
    this.fatalError = error;
    this.decisionAbort.abort();
    this.terminate();
  }

  private terminate(): void {
    for (const command of this.namespaceCommands) command.terminate();
    this.outerProcess?.terminate();
    this.queueHelper?.terminate();
    this.tcpIngress?.terminate();
    this.slirp?.terminate();
  }

  private async cleanup(): Promise<void> {
    this.stopping = true;
    this.decisionAbort.abort();
    this.timeout?.dispose();
    this.timeout = undefined;
    if (this.onAbort) this.options.signal?.removeEventListener("abort", this.onAbort);
    this.onAbort = undefined;
    this.queueLines?.close();
    this.queueLines = undefined;
    this.tcpIngressLines?.close();
    this.tcpIngressLines = undefined;
    // Admission shutdown awaits in-flight updates before flushing its UDP maps.
    for (const command of this.namespaceCommands) command.terminate();
    await Promise.allSettled([
      this.flowAdmission.close(),
      this.dnsLeases.close(),
      this.dnsProxy?.close(),
    ]);
    this.terminate();
    const workerResources = this.workerResources;
    this.workerResources = [];
    await Promise.allSettled([
      ...[...this.namespaceCommands].map(settleChild),
      settleChild(this.queueHelper),
      settleChild(this.tcpIngress),
      settleChild(this.slirp),
      this.outerExit,
      this.dnsProxy?.close(),
      this.tcpBroker.close(),
      ...workerResources.map((resource) => resource.close?.()),
    ]);
    this.outerProcess = undefined;
    this.queueHelper = undefined;
    this.tcpIngress = undefined;
    this.slirp = undefined;
    this.dnsProxy = undefined;
    this.workerNamespacePid = undefined;
    const temporaryDirectory = this.temporaryDirectory;
    this.temporaryDirectory = undefined;
    this.resolverFile = undefined;
    this.resolverDestination = undefined;
    this.nsswitchFile = undefined;
    this.nsswitchDestination = undefined;
    if (temporaryDirectory) await rm(temporaryDirectory, {recursive: true, force: true});
  }

  private gatewayPid(): number {
    const pid = this.outerProcess?.pid;
    if (!pid) throw new Error("gateway namespace process has no pid");
    return pid;
  }

  private workerPid(): number {
    const pid = this.workerNamespacePid;
    if (!pid) throw new Error("worker network namespace has no pid");
    return pid;
  }

    private namespaceArguments(networkPid: number): string[] {
      // Bubblewrap can move the worker into a restricted child user namespace.
      // Trusted helpers need authority from the gateway's governing namespace,
      // independently of which network namespace they are configuring. Keep both
      // selectors explicit: nsenter's pidfd path can otherwise attempt network
      // entry before the supplied user namespace has granted that authority.
      return [
        "--target", String(networkPid),
        `--user=/proc/${this.gatewayPid()}/ns/user`,
        "--preserve-credentials",
        "--keep-caps",
        `--net=/proc/${networkPid}/ns/net`,
      ];
    }

    private async namespaceDiagnostics(networkPid: number): Promise<string> {
      const inspect = async (label: string, pid: number | undefined): Promise<string> => {
        if (pid === undefined) return `${label} unavailable: no pid`;
        try {
          const base = `/proc/${pid}`;
          const [user, network, uidMap, status] = await Promise.all([
            readlink(`${base}/ns/user`),
            readlink(`${base}/ns/net`),
            readFile(`${base}/uid_map`, "utf8"),
            readFile(`${base}/status`, "utf8"),
          ]);
          const credentials = status.split("\n").filter((line) => (
            /^(Uid|Gid|CapInh|CapPrm|CapEff|CapBnd|CapAmb|NoNewPrivs):/.test(line)
          )).map((line) => line.replace(/\s+/g, " ")).join("; ");
          return `${label} pid=${pid} user=${user} net=${network} uid_map=${uidMap.trim().replace(/\s+/g, " ")} ${credentials}`;
        } catch (error) {
          return `${label} pid=${pid} unavailable: ${error instanceof Error ? error.message : String(error)}`;
        }
      };
      return (await Promise.all([
        inspect("caller", process.pid),
        inspect("gateway", this.outerProcess?.pid),
        inspect("worker", this.workerNamespacePid),
        inspect("network-target", networkPid),
      ])).join("\n");
    }
}

function parseUpstreamDnsAddress(resolverConfiguration: string): string {
  for (const line of resolverConfiguration.split("\n")) {
    const match = /^\s*nameserver\s+(\S+)/.exec(line);
    if (match?.[1] && isIP(match[1]) !== 0) return match[1];
  }
  throw new Error("host resolver configuration contains no supported nameserver");
}

function parseTcpIngressReady(line: string): number {
  const fields = line.split("\t");
  if (
    fields.length !== 4
    || fields[0] !== "PI_TCP_GATEWAY"
    || fields[1] !== "1"
    || fields[2] !== "READY"
    || !fields[3]
    || !/^[1-9][0-9]*$/.test(fields[3])
  ) {
    throw new Error("TCP gateway ingress sent an invalid readiness record");
  }
  const port = Number(fields[3]);
  if (!Number.isSafeInteger(port) || port > 65_535) {
    throw new Error("TCP gateway ingress sent an invalid readiness port");
  }
  return port;
}

function diagnosticTail(previous: string, chunk: Buffer): string {
  return (previous + chunk.subarray(-MAX_DIAGNOSTIC_CHARS).toString()).slice(-MAX_DIAGNOSTIC_CHARS);
}

function hostAddressForGateway(address: string): string {
  if (address === "10.0.2.2") return "127.0.0.1";
  if (address === "fd00::2") return "::1";
  return address;
}

function hostHasGlobalIpv6Connectivity(): boolean {
  const hasGlobalAddress = Object.values(networkInterfaces()).some((addresses) => addresses?.some((address) => (
    !address.internal
    && isIP(address.address) === 6
    && isGlobalIpv6Address(address.address)
  )));
  if (!hasGlobalAddress) return false;

  try {
    const defaultDestination = "0".repeat(32);
    return readFileSync("/proc/net/ipv6_route", "utf8").split("\n").some((line) => {
      const fields = line.trim().split(/\s+/);
      return fields.length >= 10
        && fields[0] === defaultDestination
        && fields[1] === "00"
        && fields[9] !== "lo"
        && (Number.parseInt(fields[8]!, 16) & 0x1) !== 0;
    });
  } catch {
    return false;
  }
}

function isGlobalIpv6Address(address: string): boolean {
  const firstGroup = Number.parseInt(address.split(":", 1)[0]!, 16);
  return Number.isFinite(firstGroup) && (firstGroup & 0xe000) === 0x2000;
}

function baseRuleset(dnsProxyPort: number, tcpBrokerPort: number): string {
  if (!Number.isSafeInteger(dnsProxyPort) || dnsProxyPort < 1 || dnsProxyPort > 65_535) {
    throw new Error("synthetic DNS proxy returned an invalid port");
  }
  if (!Number.isSafeInteger(tcpBrokerPort) || tcpBrokerPort < 1 || tcpBrokerPort > 65_535) {
    throw new Error("TCP gateway broker returned an invalid port");
  }
  return `table inet pi_network {
  map synthetic_udp4 {
    type ipv4_addr . inet_service . ipv4_addr . inet_service : ipv4_addr;
    size 4096;
  }
  map synthetic_udp6 {
    type ipv6_addr . inet_service . ipv6_addr . inet_service : ipv6_addr;
    size 4096;
  }
  chain output {
    type filter hook output priority -150; policy drop;
    oifname "lo" meta mark ${ALLOW_MARK} ct mark set ${ALLOW_MARK} accept
    oifname "lo" meta mark ${DENY_MARK} ct mark set ${DENY_MARK}
    oifname "lo" ct mark ${ALLOW_MARK} accept
    oifname "lo" ct mark ${DENY_MARK} meta l4proto tcp tcp flags & (fin | syn | rst | ack) == syn reject with tcp reset
    oifname "lo" ct mark ${DENY_MARK} meta l4proto udp reject
    oifname "lo" ct mark ${PENDING_MARK} drop
    oifname "lo" meta l4proto udp udp dport 53 reject
    oifname "lo" meta l4proto tcp tcp dport 53 reject with tcp reset
    oifname "lo" ct mark 0x0 meta l4proto tcp tcp flags & (fin | syn | rst | ack) == syn ct mark set ${PENDING_MARK} queue num 0
    oifname "lo" ct mark 0x0 meta l4proto udp ct mark set ${PENDING_MARK} queue num 0
    oifname "lo" meta l4proto tcp tcp flags & rst == rst accept
    oifname "lo" ct state related meta l4proto { icmp, ipv6-icmp } accept
    ip6 hoplimit 255 icmpv6 type { nd-router-solicit, nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert } accept
    meta mark ${DNS_ALLOW_MARK} accept
    meta mark ${DNS_DENY_MARK} meta l4proto udp reject
    meta mark ${ALLOW_MARK} ct mark set ${ALLOW_MARK} accept
    meta mark ${DENY_MARK} ct mark set ${DENY_MARK}
    ct mark ${ALLOW_MARK} accept
    ct mark ${DENY_MARK} meta l4proto tcp reject with tcp reset
    ct mark ${DENY_MARK} meta l4proto udp reject
    ct mark ${PENDING_MARK} drop
    ct mark 0x0 ip daddr 10.0.2.3 udp dport 53 queue num 0
    ct mark 0x0 ip6 daddr fd00::3 udp dport 53 queue num 0
    meta l4proto udp udp dport 53 reject
    meta l4proto tcp tcp dport 53 reject with tcp reset
    ip daddr 10.0.2.2 udp dport ${dnsProxyPort} reject
    ip6 daddr fd00::2 udp dport ${dnsProxyPort} reject
    ip daddr 10.0.2.2 tcp dport ${tcpBrokerPort} reject with tcp reset
    ip6 daddr fd00::2 tcp dport ${tcpBrokerPort} reject with tcp reset
    ct mark 0x0 meta l4proto tcp tcp flags & (fin | syn | rst | ack) == syn ct mark set ${PENDING_MARK} queue num 0
    ct mark 0x0 meta l4proto udp ct mark set ${PENDING_MARK} queue num 0
  }

  chain destination_nat {
    type nat hook output priority dstnat; policy accept;
    meta l4proto udp ct mark ${ALLOW_MARK} ip daddr 198.18.0.0/15 dnat ip to ip saddr . udp sport . ip daddr . udp dport map @synthetic_udp4
    meta l4proto udp ct mark ${ALLOW_MARK} ip6 daddr 2001:2::/48 dnat ip6 to ip6 saddr . udp sport . ip6 daddr . udp dport map @synthetic_udp6
    ip daddr 10.0.2.3 udp dport 53 dnat ip to 10.0.2.2:${dnsProxyPort}
    ip6 daddr fd00::3 udp dport 53 dnat ip6 to [fd00::2]:${dnsProxyPort}
  }
}
`;
}

function gatewayRuleset(tcpIngressPort: number): string {
  if (!Number.isSafeInteger(tcpIngressPort) || tcpIngressPort < 1 || tcpIngressPort > 65_535) {
    throw new Error("TCP gateway ingress returned an invalid port");
  }
  return `table inet pi_gateway {
  chain prerouting {
    type filter hook prerouting priority mangle; policy accept;
    iifname "${GATEWAY_LINK}" meta l4proto tcp meta mark set ${TCP_GATEWAY_MARK} tproxy to :${tcpIngressPort} accept
  }

  chain input {
    type filter hook input priority filter; policy drop;
    iifname "lo" accept
    iifname "${GATEWAY_LINK}" meta mark ${TCP_GATEWAY_MARK} accept
    iifname "${GATEWAY_LINK}" ip6 hoplimit 255 icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept
    iifname "tap0" ct state established,related accept
    iifname "tap0" ip6 hoplimit 255 icmpv6 type { nd-router-solicit, nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert } accept
  }

  chain forward {
    type filter hook forward priority filter; policy drop;
    iifname "${GATEWAY_LINK}" oifname "tap0" meta l4proto udp accept
    iifname "tap0" oifname "${GATEWAY_LINK}" ct state established,related meta l4proto udp accept
    iifname "tap0" oifname "${GATEWAY_LINK}" ct state related meta l4proto { icmp, ipv6-icmp } accept
  }

  chain output {
    type filter hook output priority filter; policy accept;
  }

  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    oifname "tap0" masquerade
  }
}
`;
}

async function readJsonLine(stream: Readable): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (data: Buffer) => {
      buffer += data.toString();
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      cleanup();
      stream.resume();
      try {
        resolve(JSON.parse(buffer.slice(0, newline)));
      } catch (error) {
        reject(error);
      }
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("bubblewrap status pipe closed before a complete status record"));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };
    stream.on("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
  });
}

function isBubblewrapStatus(value: unknown): value is BubblewrapStatus {
  if (typeof value !== "object" || value === null) return false;
  const status = value as Partial<BubblewrapStatus>;
  return Number.isSafeInteger(status["child-pid"])
    && Number.isSafeInteger(status["mnt-namespace"])
    && (status["net-namespace"] === undefined || Number.isSafeInteger(status["net-namespace"]))
    && (status["pid-namespace"] === undefined || Number.isSafeInteger(status["pid-namespace"]));
}

async function waitForData(stream: Readable): Promise<void> {
  return new Promise((resolve, reject) => {
    const onData = () => {
      cleanup();
      stream.resume();
      resolve();
    };
    const onEnd = () => {
      cleanup();
      reject(new Error("stream closed before readiness notification"));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      stream.off("data", onData);
      stream.off("end", onEnd);
      stream.off("error", onError);
    };
    stream.once("data", onData);
    stream.once("end", onEnd);
    stream.once("error", onError);
  });
}

async function settleChild(child: ManagedChildProcess | undefined): Promise<void> {
  await child?.settle();
}

function formatExit(result: NetworkRunResult): string {
  return result.signal ? `signal ${result.signal}` : `exit code ${String(result.exitCode)}`;
}
