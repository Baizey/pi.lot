import {
    isFilesystemAccess,
    MAX_GLOBAL_POLICY_REASON_BYTES,
    userPolicyLifetimes,
    PolicyAccessType,
    PolicyLifetime,
    type PolicyResult,
    type PolicyStatus,
    PolicyResponse,
} from "./types";
import type {UiDecision, UiDecisionFlowManager, UiSelectDecisionOption} from "../tui/UiDecisionFlowManager";
import {UiDecisionType, UiFlowShortcut} from "../tui/UiDecisionFlowManager";
import type {UiDecisionContext, UiDecisionField} from "../tui/UiDecisionPrompt.js";
import {policyScopeHierarchy, resolveUri} from "./PolicyScope.js";
import {isPolicyReason, MAX_POLICY_REASON_LENGTH} from "./PolicyGuidance.js";
import type {PolicySlip, PolicySlips} from "./PolicySlips.js";
import type {PolicyApprovalRequestContext} from "./AgentPolicyDecisionFlow.js";

export interface PolicyChoice extends PolicyStatus {
    uri: string;
    /** Only the queued human flow can attach reviewer guidance. */
    guide?: {slip?: string};
}

export type PolicyDecisionFlowOptions = {
    decisionFlows: UiDecisionFlowManager;
    slips?: PolicySlips;
};

export type QueuedPolicyResolution = {
    beforePrompt: () => PolicyResult | undefined;
    complete: (choice: PolicyChoice, failure?: string) => Promise<PolicyResult>;
};

/**
 * Recheck immediately before prompting; a resolved recheck skips completion.
 * Otherwise complete exactly once, keeping normal completion inside the queue
 * so installed policy is visible before the next request starts.
 */
export interface QueuedPolicyApproval {
    resolveQueuedPolicy(
        inputUri: string,
        accessType: PolicyAccessType,
        resolution: QueuedPolicyResolution,
        signal?: AbortSignal,
        requestContext?: PolicyApprovalRequestContext,
    ): Promise<PolicyResult>;
}

type PolicyApproval = {
    scope: string;
    status: PolicyResponse;
    usage: {lifetime: PolicyLifetime; guide?: boolean};
    reason?: string;
    source?: PolicySlip | null;
    confirmed?: boolean;
};

const LIFETIME_LABELS: Record<PolicyLifetime, string> = {
    [PolicyLifetime.ONCE]: "Once",
    [PolicyLifetime.SESSION]: "This session",
    [PolicyLifetime.LOCAL]: "Always on this computer",
    [PolicyLifetime.GLOBAL]: "Always synchronized",
};

const ACCESS_LABELS: Partial<Record<PolicyAccessType, string>> = {
    [PolicyAccessType.FS_READ]: "Read files (FS_READ)",
    [PolicyAccessType.FS_WRITE]: "Write files (FS_WRITE)",
    [PolicyAccessType.FS_MMAP]: "Writable mmap (FS_MMAP)",
};

export class PolicyDecisionFlow implements QueuedPolicyApproval {
    constructor(private readonly options: PolicyDecisionFlowOptions) {
    }

    async resolveQueuedPolicy(
        inputUri: string,
        accessType: PolicyAccessType,
        resolution: QueuedPolicyResolution,
        signal?: AbortSignal,
        requestContext?: PolicyApprovalRequestContext,
    ): Promise<PolicyResult> {
        const uri = resolveUri(accessType, inputUri);
        const scopes = policyScopeHierarchy(uri, accessType);
        const decisions = this.policyDecisions(uri, accessType, scopes, requestContext);
        let resolvedBeforePrompt: PolicyResult | undefined;
        let completion: Promise<PolicyResult> | undefined;
        const complete = (approval: PolicyApproval | UiFlowShortcut): Promise<PolicyResult> => {
            completion ??= Promise.resolve().then(() => {
                const choice = this.policyChoice(approval, uri, accessType, !!requestContext?.escalation);
                const name = choice.guide?.slip;
                if (name) {
                    let current: PolicySlip | undefined;
                    try {
                        current = this.options.slips?.list().find(slip => slip.name === name);
                    } catch {
                        return resolution.complete(choice, "Unable to verify the selected policy slip.");
                    }
                    if (current?.text !== choice.reason) {
                        return resolution.complete(choice, "Selected policy slip changed during approval. Review the current slip and retry.");
                    }
                }
                return resolution.complete(choice);
            });
            return completion;
        };

        const approval = await this.options.decisionFlows.runFlow(
            decisions.scope,
            decisions,
            (state) => requestContext?.escalation
                ? {scope: uri, status: PolicyResponse.DENIED, usage: {lifetime: PolicyLifetime.ONCE}, reason: ""}
                : this.cancelledApproval(state, uri),
            {
                shortcuts: {enabled: !requestContext?.escalation},
                attention: {kind: "permission", message: "Policy approval required"},
                signal,
                beforeStart: () => {
                    resolvedBeforePrompt = resolution.beforePrompt();
                    return resolvedBeforePrompt
                        ? this.approvalFromResult(resolvedBeforePrompt)
                        : undefined;
                },
                afterFinish: async (result) => {
                    if (!resolvedBeforePrompt) await complete(result);
                },
            },
        );

        return resolvedBeforePrompt ?? await complete(approval);
    }

    private policyDecisions(
        evaluatedPath: string,
        accessType: PolicyAccessType,
        scopes: string[],
        requestContext?: PolicyApprovalRequestContext,
    ): Record<keyof PolicyApproval, UiDecision<PolicyApproval>> {
        const policyKind = isFilesystemAccess(accessType) ? "Path" : "Network";
        const escalation = requestContext?.escalation;
        const steps = escalation ? 4 : 3;
        let slips: readonly PolicySlip[] = [];
        let slipError = false;
        const loadSlips = () => {
            if (!escalation?.canGuide || !this.options.slips) return;
            try {
                slips = this.options.slips.list();
            } catch {
                // A broken local library must not prevent a manual response.
                slipError = true;
            }
        };
        const requestingAgent = requestContext?.ancestry.find((agent) => (
            agent.agentIdentifier === requestContext.requestingAgentIdentifier
        ));
        const context = (state: Partial<PolicyApproval>): UiDecisionContext => ({
            summary: [
                ...(state.source ? [{label: "Slip", value: state.source.text, multiline: true, essential: true}] : []),
                {label: "Access", value: ACCESS_LABELS[accessType] ?? accessType, essential: true},
                {label: "Target", value: evaluatedPath, essential: true},
                ...(escalation ? [{label: "Reviewer", value: escalation.question, essential: true}] : []),
                ...(escalation && !escalation.canGuide ? [{label: "Guidance", value: "Full · remove entries in /policy"}] : []),
                ...(slipError ? [{label: "Slips", value: "Library unavailable · enter a reason manually"}] : []),
                ...(escalation && state.usage ? [{
                    label: "Lifetime",
                    value: state.usage.guide ? `Once + guide ${requestContext.requestingAgentIdentifier} and descendants`
                        : LIFETIME_LABELS[state.usage.lifetime],
                    essential: true,
                }] : []),
                ...(state.scope ? [{label: "Scope", value: state.scope, essential: true}] : []),
                ...(state.status ? [{label: "Decision", value: state.status === PolicyResponse.ALLOWED ? "Allow" : "Deny", essential: true}] : []),
                ...(requestContext ? [{
                    label: "Requesting agent",
                    value: `${requestingAgent ? `${boundedText(requestingAgent.role, 120)} ` : ""}[${boundedText(requestContext.requestingAgentIdentifier, 200)}]`,
                }] : []),
                ...(requestContext?.toolCall.toolName || requestContext?.toolCall.toolCallId
                    ? [{label: "Tool", value: boundedText(requestContext.toolCall.toolName ?? "unknown", 120)}]
                    : []),
                ...(requestContext?.toolCall.purpose ? [{label: "Purpose", value: boundedText(requestContext.toolCall.purpose, 500)}] : []),
                ...(requestContext?.toolCall.command ? [{label: "Command", value: boundedText(requestContext.toolCall.command, 8_000), multiline: true}] : []),
            ],
            details: this.requestContextDetails(requestContext),
        });

        return {
            scope: {
                type: UiDecisionType.SELECT,
                key: "scope",
                title: `${policyKind} policy scope · 1/${steps}`,
                context,
                options: scopes.map((scope) => ({title: scope, value: scope, next: "status"})),
            },
            status: {
                type: UiDecisionType.SELECT,
                key: "status",
                title: `${policyKind} policy decision · 2/${steps}`,
                context,
                options: [
                    {title: "Allow", value: PolicyResponse.ALLOWED, next: "usage"},
                    {title: "Deny", value: PolicyResponse.DENIED, next: "usage"},
                ],
            },
            usage: {
                type: UiDecisionType.SELECT,
                key: "usage",
                title: `${policyKind} policy lifetime · 3/${steps}`,
                context,
                options: () => {
                    loadSlips();
                    return this.usageOptions(accessType, escalation, slips.length > 0);
                },
            },
            source: {
                type: UiDecisionType.SELECT,
                key: "source",
                title: "Guide this branch",
                context,
                options: () => [
                    {title: "Write a reason", value: null, next: "reason"},
                    ...slips.map(slip => ({title: `/${slip.name}`, value: slip, next: "confirmed" as const})),
                ],
            },
            confirmed: {
                type: UiDecisionType.SELECT,
                key: "confirmed",
                title: state => `Use /${state.source?.name} for this branch?`,
                context,
                options: [
                    {title: "Use this slip", value: true, next: null},
                    {title: "Choose another reason", value: false, next: "source"},
                ],
            },
            reason: {
                type: UiDecisionType.INPUT,
                key: "reason",
                title: state => {
                    if (!escalation) return "Reason for denying access (optional)";
                    if (state.reason !== undefined) {
                        const limit = state.usage?.lifetime === PolicyLifetime.GLOBAL
                            ? ` (max ${MAX_GLOBAL_POLICY_REASON_BYTES} UTF-8 bytes)` : "";
                        return `Enter 1–${MAX_POLICY_REASON_LENGTH} plain text characters${limit}`;
                    }
                    return state.usage?.guide ? "Reason · guide this branch" : "Reason (required)";
                },
                context,
                placeholder: (state) => escalation ? "Why?" : this.defaultReason(state.status ?? PolicyResponse.DENIED, accessType),
                next: state => escalation && !isPolicyReason(state.reason, state.usage?.lifetime) ? "reason" : null,
            },
        } satisfies Record<keyof PolicyApproval, UiDecision<PolicyApproval>>;
    }

    private usageOptions(
        accessType: PolicyAccessType,
        escalation: PolicyApprovalRequestContext["escalation"],
        hasSlips: boolean,
    ): UiSelectDecisionOption<PolicyApproval>[] {
        const options = userPolicyLifetimes(accessType).map<UiSelectDecisionOption<PolicyApproval>>(lifetime => ({
            title: LIFETIME_LABELS[lifetime],
            value: {lifetime},
            next: escalation ? "reason" : this.reasonDecisionAfterDenial,
        }));
        if (escalation?.canGuide) {
            options.splice(1, 0, {
                title: "Once + guide this branch",
                value: {lifetime: PolicyLifetime.ONCE, guide: true},
                next: hasSlips ? "source" : "reason",
            });
        }
        return options;
    }

    private policyChoice(
        approval: PolicyApproval | UiFlowShortcut,
        evaluatedPath: string,
        accessType: PolicyAccessType,
        escalated: boolean,
    ): PolicyChoice {
        const resolved = this.resolveShortcut(approval, evaluatedPath, accessType);
        const slip = resolved.confirmed ? resolved.source : undefined;
        const reason = slip?.text ?? resolved.reason;
        return {
            uri: resolved.scope,
            accessType,
            lifetime: resolved.usage.lifetime,
            status: resolved.status,
            reason: escalated ? reason ?? "" : reason || this.defaultReason(resolved.status, accessType),
            ...(resolved.usage.guide && {guide: {slip: slip?.name}}),
        };
    }

    private approvalFromResult(result: PolicyResult): PolicyApproval {
        return {
            scope: result.matchedPattern,
            status: result.matchedStatus,
            usage: {lifetime: result.matchedLifetime},
            reason: result.matchedReason,
        };
    }

    private resolveShortcut(
        approval: PolicyApproval | UiFlowShortcut,
        evaluatedPath: string,
        accessType: PolicyAccessType,
    ): PolicyApproval {
        if (approval === UiFlowShortcut.ALLOW_ALL_ONCE) {
            return {
                scope: evaluatedPath,
                status: PolicyResponse.ALLOWED,
                usage: {lifetime: PolicyLifetime.ONCE},
                reason: this.defaultReason(PolicyResponse.ALLOWED, accessType),
            };
        }
        if (approval === UiFlowShortcut.DENY_ALL_ONCE) {
            return {
                scope: evaluatedPath,
                status: PolicyResponse.DENIED,
                usage: {lifetime: PolicyLifetime.ONCE},
                reason: this.defaultReason(PolicyResponse.DENIED, accessType),
            };
        }
        return approval;
    }

    private cancelledApproval(
        state: Partial<PolicyApproval>,
        evaluatedPath: string,
    ): PolicyApproval {
        return {
            scope: state.scope ?? evaluatedPath,
            status: PolicyResponse.DENIED,
            usage: {lifetime: PolicyLifetime.ONCE},
            reason: `Access denied: ${this.flowCancelReason(state, evaluatedPath)}`,
        };
    }

    private reasonDecisionAfterDenial(state: Partial<PolicyApproval>): keyof PolicyApproval | null {
        return state.status === PolicyResponse.DENIED ? "reason" : null;
    }

    private flowCancelReason(state: Partial<PolicyApproval>, evaluatedPath: string): string {
        if (!state.scope) return `No uri policy scope selected for ${JSON.stringify(evaluatedPath)}.`;
        if (!state.status) return "No uri policy decision selected.";
        if (!state.usage) return "No uri policy lifetime selected.";
        return "No uri policy denial reason was completed.";
    }

    private defaultReason(status: PolicyResponse, accessType: PolicyAccessType): string {
        return `User selected ${status} for ${accessType}.`;
    }

    private requestContextDetails(context?: PolicyApprovalRequestContext): UiDecisionField[] {
        if (!context) return [];
        return [
            {label: "Policy request", value: boundedText(context.requestId, 200)},
            ...(context.toolCall.toolCallId
                ? [{label: "Tool call", value: boundedText(context.toolCall.toolCallId, 200)}]
                : []),
            {
                label: "Authority ancestry",
                multiline: true,
                value: context.ancestry.map((agent) => (
                    `${boundedText(agent.role, 120)} [${boundedText(agent.agentIdentifier, 200)}]: ${boundedText(agent.task, 500)}`
                )).join("\n"),
            },
        ];
    }

}

function boundedText(value: string, maximum: number): string {
    return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`;
}
