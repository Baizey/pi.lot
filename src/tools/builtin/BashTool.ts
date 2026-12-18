import type {BashOperations, BashToolDetails, ExtensionAPI, ToolDefinition} from "@earendil-works/pi-coding-agent";
import {createBashToolDefinition} from "@earendil-works/pi-coding-agent";
import {Type, type Static} from "typebox";
import type {ToolCallPathPolicyEvaluator} from "../../policy/PolicyRuntime";
import type {ToolPresentationSpec} from "../../tui/tool/ToolPresentation";
import {ToolArgumentLayout, ToolArgumentPlacement, ToolTextDirection} from "../../tui/tool/ToolPresentation";
import {ThemeColor} from "../../tui/Color";
import type {PilotSessionRuntimeInterface} from "../../runtime/PilotSessionRuntime";
import {runNetworkSandboxedCommand} from "../../policy/network/NetworkSandbox";
import {DEFAULT_NETWORK_POLICY_GRANULARITY, NetworkDecisionCoordinator} from "../../policy/network/NetworkPolicy";
import {NetworkPolicyAuthorizer} from "../../policy/network/NetworkPolicyAuthorizer";
import {NetworkDecision} from "../../policy/network/network-queue-protocol";
import type {HostCredentialIpcOptions} from "../../policy/network/ipc/HostCredentialIpc";
import {ToolDisplayRows} from "../../tui/tool/ToolDisplayRows";
import type {NativeFilesystemPolicyView} from "../../policy/path/native/NativeFilesystemPolicyView.js";
import {withNativeFuseFilesystem} from "../../policy/path/native/native-fuse-runner.js";
import {withKernelSearch, type KernelSearchMount} from "../../policy/path/native/KernelSearch.js";
import type {NativeFuseSessionBroker} from "../../policy/path/native/NativeFuseSessionBroker.js";

const MAX_PURPOSE_LENGTH = 160;
const PURPOSE_LENGTH = `1–${MAX_PURPOSE_LENGTH} characters`;
const BASH_PARAMETERS = Type.Object({
    command: Type.String({description: "Shell command to execute"}),
    timeout: Type.Optional(Type.Number({description: "Timeout in seconds (optional, no default timeout)"})),
    purpose: Type.String({description: `A short, one-line explanation of what the command will achieve (${PURPOSE_LENGTH})`}),
});

type BashToolInput = Static<typeof BASH_PARAMETERS>;

const BASH_PRESENTATION = {
    toolName: "bash",
    arguments: [
        {
            key: "purpose",
            placement: ToolArgumentPlacement.TITLE_PRIMARY,
            color: ThemeColor.text,
        },
        {
            key: "timeout",
            placement: ToolArgumentPlacement.TITLE_SECONDARY,
            format: (value) => typeof value === "number" ? ` (timeout ${value}s)` : "",
            color: ThemeColor.muted,
        },
        {
            key: "command",
            layout: ToolArgumentLayout.BLOCK,
            direction: ToolTextDirection.HEAD,
            previewDirection: ToolTextDirection.TAIL,
            color: ThemeColor.text,
        },
    ],
    result: {
        direction: ToolTextDirection.TAIL,
    },
} satisfies ToolPresentationSpec<BashToolInput>;

export class BashTool {
    private registered = false;
    private definition: ToolDefinition<any, any> | undefined;

    constructor(
        private readonly pi: ExtensionAPI,
        private readonly runtimeProvider: () => PilotSessionRuntimeInterface,
        private readonly displayRows: ToolDisplayRows,
    ) {
    }

    register(): void {
        if (this.registered) throw new Error("FUSE builtin-bash tool is already registered");
        this.registered = true;
        this.pi.registerTool(this.toolDefinition());
    }

    toolDefinition(): ToolDefinition<any, any> {
        if (this.definition) return this.definition;
        const bashDefinition = createBashToolDefinition(process.cwd());
        this.definition = {
            ...bashDefinition,
            description: `${bashDefinition.description} Include a concise, one-line purpose for the command.`,
            parameters: BASH_PARAMETERS,
            // Avoid adding Bash to Anthropic's strict tool schema complexity budget.
            constrainedSampling: false,
            prepareArguments: undefined,
            ...this.displayRows.bind(BASH_PRESENTATION),
            execute: async (id, params, signal, onUpdate, ctx) => {
                const {command, purpose} = params;
                if (!purpose || purpose.length > MAX_PURPOSE_LENGTH * 2 || [...purpose].length > MAX_PURPOSE_LENGTH) {
                    throw new Error(`Invalid bash purpose: expected ${PURPOSE_LENGTH}.`);
                }
                const runtime = this.runtimeProvider();
                const agentIdentifier = ctx.sessionManager.getSessionId();
                const toolCall = {
                    toolCallId: id,
                    toolName: "bash",
                    command,
                    purpose,
                };
                const nativePolicyView = runtime.policyRuntime.beginNativeFilesystemToolCall(
                    agentIdentifier,
                    toolCall,
                );
                const policy = async (...args: Parameters<ToolCallPathPolicyEvaluator>) => (
                    await nativePolicyView.evaluate(...args)
                ).result;
                try {
                    const sandboxedBash = createBashToolDefinition(ctx.cwd, {
                        operations: this.createOperations(
                            policy,
                            runtime.fullNetworkInspection,
                            runtime.hostCredentialIpc,
                            nativePolicyView,
                            runtime.nativeFuseSessionBroker,
                        ),
                    });
                    return await sandboxedBash.execute(id, params, signal, onUpdate, ctx);
                } finally {
                    nativePolicyView.close();
                }
            },
        } satisfies ToolDefinition<typeof BASH_PARAMETERS, BashToolDetails | undefined>;
        return this.definition;
    }

    private createOperations(
        policy: ToolCallPathPolicyEvaluator,
        fullNetworkInspection: boolean,
        hostCredentialIpc: HostCredentialIpcOptions | undefined,
        nativePolicyView: NativeFilesystemPolicyView,
        nativeFuseSessionBroker?: NativeFuseSessionBroker,
    ): BashOperations {
        return {
            exec: async (command, cwd, {onData, signal, timeout, env}) => {
                const report = (message: string) => onData(Buffer.from(`${message}\n`));
                const networkAuthorizer = new NetworkPolicyAuthorizer({policyEvaluator: policy, report});
                const decisions = new NetworkDecisionCoordinator({
                    granularity: DEFAULT_NETWORK_POLICY_GRANULARITY,
                    decide: networkAuthorizer.decide,
                });
                const reportFuseDecisionError = (error: unknown) => {
                    onData(Buffer.from(
                        `[pi.lot:fuse] decision=DENY error=${JSON.stringify(this.errorMessage(error))}\n`,
                    ));
                };
                const runNetworkSandbox = (mediatedHostRoot: string, resolvedCwd: string,
                    filesystemSignal?: AbortSignal, kernelSearch?: KernelSearchMount) => runNetworkSandboxedCommand({
                    command: ["/bin/bash", "-c", command],
                    cwd: resolvedCwd,
                    mediatedHostRoot,
                    kernelSearch,
                    env,
                    hostCredentialIpc,
                    signal: filesystemSignal ?? signal,
                    timeoutSeconds: timeout,
                    approvalWaitScope: nativePolicyView.approvalWaitScope,
                    onStdout: onData,
                    onStderr: onData,
                    onDecisionError: (error) => {
                        onData(Buffer.from(
                            `[pi.lot:network] decision=${NetworkDecision.DENY} error=${JSON.stringify(this.errorMessage(error))}\n`,
                        ));
                    },
                    onNetworkError: (error) => {
                        onData(Buffer.from(
                            `[pi.lot:network] error=${JSON.stringify(this.errorMessage(error))}\n`,
                        ));
                    },
                    onIpcError: (error) => {
                        onData(Buffer.from(
                            `[pi.lot:ipc] error=${JSON.stringify(this.errorMessage(error))}\n`,
                        ));
                    },
                    decide: (event, decisionSignal) => decisions.decide(event, decisionSignal),
                    authorizeProtocol: networkAuthorizer.authorizeProtocol,
                    authorizeHttpRequest: fullNetworkInspection
                        ? networkAuthorizer.authorizeHttpRequest
                        : undefined,
                });
                const options = {
                    cwd,
                    signal,
                    policyView: nativePolicyView,
                    onDecisionError: reportFuseDecisionError,
                    onPolicyDeny: report,
                    sessionBroker: nativeFuseSessionBroker,
                };
                const result = await withNativeFuseFilesystem(options, context => withKernelSearch(
                    {...options, cwd: context.cwd, signal: context.signal ?? signal}, command, env ?? process.env,
                    (workerSignal, mount) => runNetworkSandbox(context.mediatedHostRoot, context.cwd, workerSignal, mount),
                ));

                if (result.signal) throw new Error(`network worker terminated by ${result.signal}`);
                return {exitCode: result.exitCode};
            },
        };
    }

    private errorMessage(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }
}
