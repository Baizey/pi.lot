import crypto from "node:crypto";
import {ApprovalWaitScope} from "../runtime/ApprovalWaitScope.js";
import {
    DEFAULT_POLICY_APPROVAL_TIMEOUT_MILLISECONDS,
    PolicyApprovalDeadline,
    PolicyApprovalTimeoutError,
} from "./PolicyApprovalDeadline.js";
import {
    PolicyApprovalRoute,
    type AgentPolicyApprovalRequest,
    type LlmPolicyApprovalRequest,
    type ReviewerDecision,
    ReviewerVerdict,
    AgentPolicyDecisionFlow,
    PolicyApprovalRequestContext,
    PolicyPrincipalContext,
    PolicyToolCallContext,
} from "./AgentPolicyDecisionFlow.js";
import type {PolicyChoice, QueuedPolicyApproval} from "./PolicyDecisionFlow.js";
import {isPolicyReason, PolicyGuidance, type PolicyGuideline} from "./PolicyGuidance.js";
import {PolicyEngine} from "./PolicyEngine";
import {PolicyTarget, policyScopeCovers, policyScopeHierarchy, resolveUri} from "./PolicyScope.js";
import {
    isFilesystemAccess,
    userPolicyLifetimes,
    isPersistedLifetime,
    type Policy,
    PolicyAccessType,
    PolicyArea,
    POLICY_AREAS,
    PolicyFallbackResponse,
    PolicyLifetime,
    PolicyResolutionSource,
    PolicyResponse,
    PolicyResult,
    type PolicyStatus,
    policyAreaAccessTypes,
    policyAreaForAccessType,
} from "./types";
import type {PolicyDaoInterface} from "../storage/PolicyDao";
import {initialPolicyDefaults, parsePolicyDefaults, type PolicyDefaultJsonStorageInterface, type ResponseDefaults} from "./defaults.js";
import {UNIVERSAL_NETWORK_POLICY_PATTERN} from "./network/ParsedUri.js";
import {
    NativeFilesystemPolicyBase,
    NativeFilesystemPolicyView,
    type NativeFilesystemPolicyLayer,
} from "./path/native/NativeFilesystemPolicyView.js";
import {
    boundedPolicyApprovalAuditRecord,
    type PolicyApprovalAuditLogInterface,
    PolicyApprovalAuditOutcome,
    type PolicyApprovalAuditRecord,
} from "./PolicyApprovalAuditLog.js";

export type ToolCallPathPolicyEvaluator = (
    path: string,
    accessType: PolicyAccessType,
    signal?: AbortSignal,
) => Promise<PolicyResult>;

/** Internal construction settings; not exposed through session or user configuration. */
export type PolicyRuntimeOptions = {
    userApprovalTimeoutMilliseconds?: number;
};

export interface PolicyPrincipalRegistry {
    registerPolicyPrincipal(
        agentIdentifier: string,
        parentAgentIdentifier: string,
        inheritedAreas: readonly PolicyArea[],
        context?: PolicyPrincipalContext,
    ): void;

    updatePolicyPrincipalContext?(
        agentIdentifier: string,
        context: Partial<PolicyPrincipalContext>,
    ): void;

    removePolicyPrincipal(agentIdentifier: string): void;

    setPolicyApprovalWaitScope(agentIdentifier: string, scope: ApprovalWaitScope | undefined): void;
}

type PolicyPrincipal = {
    agentIdentifier: string;
    parentAgentIdentifier?: string;
    children: Set<string>;
    policies: PolicyEngine;
    policyRevision: number;
    context: PolicyPrincipalContext;
    contextRevision: number;
    approvalWaitScope?: ApprovalWaitScope;
};

type PrincipalPathSnapshot = {
    path: PolicyPrincipal[];
    policyRevisions: number[];
    contextRevisions: number[];
};

type FallbackSnapshot = {
    area: PolicyArea;
    revision: number;
};

type ReviewerEscalation = {
    request: LlmPolicyApprovalRequest;
    decision: ReviewerDecision;
};

type AncestorAuthority = PrincipalPathSnapshot & {
    authorityPrincipal: PolicyPrincipal;
    authority: PolicyResult;
    fallback?: FallbackSnapshot;
};

enum AncestorResolutionKind {
    AUTHORITY = "authority",
    DENIED = "denied",
    USER = "user",
}

type AncestorResolution =
    | {kind: AncestorResolutionKind.AUTHORITY; value: AncestorAuthority}
    | {kind: AncestorResolutionKind.DENIED; result: PolicyResult}
    | {kind: AncestorResolutionKind.USER};

const MAX_AGENT_POLICY_SCOPES = 32;
const MAX_AGENT_POLICY_SCOPE_CHARS = 32_000;
const MAX_POLICY_URI_CHARS = 16_000;
const ROOT_AGENT_CONTEXT: PolicyPrincipalContext = Object.freeze({
    role: "Root agent",
    task: "Active root orchestration session",
});

export class PolicyRuntime implements PolicyPrincipalRegistry {
    private readonly principals = new Map<string, PolicyPrincipal>();
    private readonly rootFallbackPolicies = new PolicyEngine();
    private readonly rootAgentIdentifier: string;
    private agentDecisionFlow: AgentPolicyDecisionFlow | undefined;
    private readonly fallbackRevisions = initialFallbackRevisions();
    private readonly nativeFilesystemViews = new Set<NativeFilesystemPolicyView>();
    private readonly nativeFilesystemPolicyBases = new Map<string, NativeFilesystemPolicyBase>();
    private closing = false;
    private readonly userApprovalTimeoutMilliseconds: number;
    readonly defaultResponses: ResponseDefaults;
    private readonly guidance = new PolicyGuidance();

    activeGuidance(): readonly PolicyGuideline[] {
        return this.guidance.list();
    }

    revokeGuidance(entry: PolicyGuideline): void {
        this.guidance.remove(entry);
    }

    constructor(
        agentIdentifier: string,
        private readonly database: PolicyDaoInterface,
        private readonly decisionFlow: QueuedPolicyApproval,
        private readonly defaultsStore?: PolicyDefaultJsonStorageInterface,
        rootContext: PolicyPrincipalContext = ROOT_AGENT_CONTEXT,
        private readonly approvalAudit?: PolicyApprovalAuditLogInterface,
        options: PolicyRuntimeOptions = {},
    ) {
        this.userApprovalTimeoutMilliseconds = options.userApprovalTimeoutMilliseconds
            ?? DEFAULT_POLICY_APPROVAL_TIMEOUT_MILLISECONDS;
        if (!Number.isInteger(this.userApprovalTimeoutMilliseconds)
            || this.userApprovalTimeoutMilliseconds < 1
            || this.userApprovalTimeoutMilliseconds > 2_147_483_647) {
            throw new RangeError("User policy approval timeout must be an integer between 1 and 2147483647 milliseconds.");
        }
        this.rootAgentIdentifier = agentIdentifier;
        this.principals.set(agentIdentifier, {
            agentIdentifier,
            children: new Set(),
            policies: new PolicyEngine(database.loadPolicies()),
            policyRevision: 0,
            context: normalizedPrincipalContext(rootContext),
            contextRevision: 0,
        });
        this.defaultResponses = parsePolicyDefaults(defaultsStore ? defaultsStore.load() : initialPolicyDefaults);
        this.setFallbacks();
        this.nativeFilesystemPolicyBases.set(
            agentIdentifier,
            this.createNativeFilesystemPolicyBase(this.requirePrincipal(agentIdentifier)),
        );
    }

    async once(
        agentIdentifier: string,
        path: string,
        accessType: PolicyAccessType,
        signal?: AbortSignal,
        toolCall: PolicyToolCallContext = {},
    ): Promise<PolicyResult> {
        return this.beginToolCall(agentIdentifier, toolCall)(path, accessType, signal);
    }

    beginToolCall(
        agentIdentifier: string,
        toolCall: PolicyToolCallContext = {},
    ): ToolCallPathPolicyEvaluator {
        const oncePolicies = new PolicyEngine();
        const principal = this.requirePrincipal(agentIdentifier);
        const context = normalizedToolCallContext(toolCall);
        return this.toolCallEvaluator(principal, oncePolicies, context);
    }

    beginNativeFilesystemToolCall(
        agentIdentifier: string,
        toolCall: PolicyToolCallContext = {},
    ): NativeFilesystemPolicyView {
        const oncePolicies = new PolicyEngine();
        const principal = this.requirePrincipal(agentIdentifier);
        const context = normalizedToolCallContext(toolCall);
        const policyBase = this.nativeFilesystemPolicyBases.get(agentIdentifier);
        if (!policyBase) throw new Error(`Native filesystem policy base is unavailable: ${agentIdentifier}`);
        const approvalWaitScope = new ApprovalWaitScope(
            ApprovalWaitScope.current() ?? principal.approvalWaitScope,
        );
        const view = new NativeFilesystemPolicyView(
            policyBase,
            this.toolCallEvaluator(principal, oncePolicies, context, approvalWaitScope),
            () => ({
                policies: filesystemPolicies(oncePolicies.allPolicies()),
                resolutionSource: PolicyResolutionSource.EXISTING_USER_POLICY,
            }),
            (closed) => this.nativeFilesystemViews.delete(closed),
            approvalWaitScope,
        );
        this.nativeFilesystemViews.add(view);
        return view;
    }

    setPolicyApprovalWaitScope(agentIdentifier: string, scope: ApprovalWaitScope | undefined): void {
        this.requirePrincipal(agentIdentifier).approvalWaitScope = scope;
    }

    setAgentDecisionFlow(flow: AgentPolicyDecisionFlow | undefined): void {
        this.agentDecisionFlow = flow;
    }

    beginShutdown(): void {
        this.closing = true;
        this.guidance.clear();
        this.agentDecisionFlow = undefined;
        for (const view of [...this.nativeFilesystemViews]) view.close();
        for (const policyBase of this.nativeFilesystemPolicyBases.values()) policyBase.close();
    }

    setDefaultResponse(area: PolicyArea, response: PolicyFallbackResponse): void {
        if (this.defaultResponses[area] === response) return;
        this.defaultResponses[area] = response;
        this.fallbackRevisions[area]++;
        this.setFallback(area, response);
    }

    saveDefaultResponses(): void {
        if (!this.defaultsStore) throw new Error("Policy defaults persistence is not configured.");
        this.defaultsStore.save(this.defaultResponses);
    }

    resetDefaultResponses(): void {
        // Validate the complete snapshot before changing any live fallback.
        const defaults = parsePolicyDefaults(this.defaultsStore ? this.defaultsStore.load() : initialPolicyDefaults);
        for (const area of POLICY_AREAS) {
            this.setDefaultResponse(area, defaults[area]);
        }
    }

    registerPolicyPrincipal(
        agentIdentifier: string,
        parentAgentIdentifier: string,
        inheritedAreas: readonly PolicyArea[],
        context: PolicyPrincipalContext = {role: "Subagent", task: "Delegated work"},
    ): void {
        if (this.principals.has(agentIdentifier)) {
            throw new Error(`An agent is already registered with this identifier: ${agentIdentifier}`);
        }
        const parent = this.requirePrincipal(parentAgentIdentifier);
        const policies = new PolicyEngine();
        policies.addStoredPolicies(this.inheritedPolicySnapshot(parent, inheritedAreas));
        const principal: PolicyPrincipal = {
            agentIdentifier,
            parentAgentIdentifier,
            children: new Set(),
            policies,
            policyRevision: 0,
            context: normalizedPrincipalContext(context),
            contextRevision: 0,
        };
        this.principals.set(agentIdentifier, principal);
        this.nativeFilesystemPolicyBases.set(
            agentIdentifier,
            this.createNativeFilesystemPolicyBase(principal),
        );
        parent.children.add(agentIdentifier);
    }

    updatePolicyPrincipalContext(
        agentIdentifier: string,
        context: Partial<PolicyPrincipalContext>,
    ): void {
        const principal = this.requirePrincipal(agentIdentifier);
        principal.context = normalizedPrincipalContext({...principal.context, ...context});
        principal.contextRevision++;
    }

    removePolicyPrincipal(agentIdentifier: string): void {
        const principal = this.requirePrincipal(agentIdentifier);
        if (agentIdentifier === this.rootAgentIdentifier) {
            throw new Error("The root policy principal cannot be removed");
        }
        if (principal.children.size > 0) {
            throw new Error(`Policy principal still has registered children: ${agentIdentifier}`);
        }
        for (const view of [...this.nativeFilesystemViews]) {
            if (view.agentIdentifier === agentIdentifier) view.close();
        }
        this.nativeFilesystemPolicyBases.get(agentIdentifier)?.close();
        this.nativeFilesystemPolicyBases.delete(agentIdentifier);
        if (principal.parentAgentIdentifier) {
            this.requirePrincipal(principal.parentAgentIdentifier).children.delete(agentIdentifier);
        }
        this.guidance.release(agentIdentifier);
        this.principals.delete(agentIdentifier);
    }

    private toolCallEvaluator(
        principal: PolicyPrincipal,
        oncePolicies: PolicyEngine,
        context: PolicyToolCallContext,
        approvalWaitScope = ApprovalWaitScope.current() ?? principal.approvalWaitScope,
    ): ToolCallPathPolicyEvaluator {
        // Capture both owners: native callbacks can lose context, and retained transports can
        // carry an older async scope even while this principal has a fresh turn budget.
        const approvalWaitScopes = [...new Set(
            [approvalWaitScope, principal.approvalWaitScope].filter(
                (scope): scope is ApprovalWaitScope => scope !== undefined,
            ),
        )];
        return (path, accessType, signal) => this.evaluate(
            principal,
            path,
            accessType,
            oncePolicies,
            context,
            signal,
            approvalWaitScopes,
        );
    }

    private createNativeFilesystemPolicyBase(principal: PolicyPrincipal): NativeFilesystemPolicyBase {
        return new NativeFilesystemPolicyBase(
            principal.agentIdentifier,
            () => this.nativeFilesystemPolicyLayers(principal),
        );
    }

    private nativeFilesystemPolicyLayers(
        principal: PolicyPrincipal,
    ): NativeFilesystemPolicyLayer[] {
        const layers: NativeFilesystemPolicyLayer[] = [
            {
                policies: filesystemPolicies(principal.policies.allPolicies()),
                resolutionSource: PolicyResolutionSource.EXISTING_USER_POLICY,
            },
        ];
        if (principal.agentIdentifier === this.rootAgentIdentifier) {
            layers.push({
                policies: filesystemPolicies(this.rootFallbackPolicies.allPolicies()),
                resolutionSource: PolicyResolutionSource.SYSTEM,
            });
        }
        return layers;
    }

    private notifyNativeFilesystemPolicyBase(principal: PolicyPrincipal): void {
        this.nativeFilesystemPolicyBases.get(principal.agentIdentifier)?.policyStateChanged();
    }

    private async evaluate(
        principal: PolicyPrincipal,
        inputUri: string,
        accessType: PolicyAccessType,
        oncePolicies: PolicyEngine,
        toolCall: PolicyToolCallContext,
        signal?: AbortSignal,
        approvalWaitScopes: readonly ApprovalWaitScope[] = [],
    ): Promise<PolicyResult> {
        if (inputUri.length > MAX_POLICY_URI_CHARS) {
            return failedClosedResult(
                boundedText(inputUri, MAX_POLICY_URI_CHARS),
                accessType,
                "Policy target exceeds the maximum supported length.",
            );
        }
        const target = new PolicyTarget(inputUri, accessType);
        const {uri} = target;
        if (this.closing) {
            return failedClosedResult(uri, accessType, "Policy runtime is shutting down.");
        }
        const local = principal.policies.evaluate(uri, accessType);
        if (local) return local;

        if (principal.agentIdentifier === this.rootAgentIdentifier) {
            const fallback = this.rootFallbackPolicies.evaluate(uri, accessType);
            if (fallback) return systemFallbackResult(fallback);
        }

        const once = oncePolicies.evaluate(uri, accessType);
        if (once) return once;

        const ancestor = this.resolveAncestorAuthority(principal, uri, accessType);
        if (ancestor.kind === AncestorResolutionKind.DENIED) return ancestor.result;
        if (ancestor.kind === AncestorResolutionKind.AUTHORITY) {
            return this.evaluateApproval(approvalWaitScopes, () => this.askAuthorizedAncestor(
                principal,
                ancestor.value,
                target,
                oncePolicies,
                toolCall,
                signal,
            ));
        }

        const fallback = this.defaultResponses[policyAreaForAccessType(accessType)];
        if (fallback === PolicyFallbackResponse.ask_llm) {
            return this.evaluateApproval(approvalWaitScopes, () => this.askLlmFallback(
                principal,
                target,
                oncePolicies,
                toolCall,
                signal,
            ));
        }
        if (fallback === PolicyFallbackResponse.ask_user) {
            return this.evaluateApproval(approvalWaitScopes, () => (
                this.askUser(principal, target, oncePolicies, toolCall, signal)
            ));
        }
        return failedClosedResult(
            uri,
            accessType,
            `Policy fallback ${fallback} had no matching automated policy.`,
        );
    }

    private async evaluateApproval(
        scopes: readonly ApprovalWaitScope[],
        evaluate: () => Promise<PolicyResult>,
    ): Promise<PolicyResult> {
        const releases: (() => void)[] = [];
        try {
            for (const scope of scopes) releases.push(scope.beginWait());
            return await evaluate();
        } finally {
            const errors: unknown[] = [];
            for (const release of releases.reverse()) {
                try {
                    release();
                } catch (error) {
                    errors.push(error);
                }
            }
            if (errors.length > 0) throw new AggregateError(errors, "Policy approval wait cleanup failed");
        }
    }

    private resolveAncestorAuthority(
        requester: PolicyPrincipal,
        uri: string,
        accessType: PolicyAccessType,
    ): AncestorResolution {
        const path = [requester];
        let current = requester;
        while (current.parentAgentIdentifier) {
            const parent = this.requirePrincipal(current.parentAgentIdentifier);
            path.push(parent);
            const authority = this.evaluatePrincipalAuthority(parent, uri, accessType);
            if (authority?.matchedStatus === PolicyResponse.DENIED) {
                return {kind: AncestorResolutionKind.DENIED, result: authority};
            }
            if (authority?.matchedStatus === PolicyResponse.ALLOWED) {
                return {
                    kind: AncestorResolutionKind.AUTHORITY,
                    value: {
                        authorityPrincipal: parent,
                        authority,
                        ...this.principalPathSnapshot(path),
                        fallback: authority.resolutionSource === PolicyResolutionSource.SYSTEM
                            ? this.fallbackSnapshot(accessType)
                            : undefined,
                    },
                };
            }
            current = parent;
        }
        return {kind: AncestorResolutionKind.USER};
    }

    private evaluatePrincipalAuthority(
        principal: PolicyPrincipal,
        uri: string,
        accessType: PolicyAccessType,
    ): PolicyResult | null {
        const local = principal.policies.evaluate(uri, accessType);
        if (local || principal.agentIdentifier !== this.rootAgentIdentifier) return local;
        const fallback = this.rootFallbackPolicies.evaluate(uri, accessType);
        return fallback ? systemFallbackResult(fallback) : null;
    }

    private async askAuthorizedAncestor(
        requester: PolicyPrincipal,
        source: AncestorAuthority,
        target: PolicyTarget,
        oncePolicies: PolicyEngine,
        toolCall: PolicyToolCallContext,
        signal?: AbortSignal,
    ): Promise<PolicyResult> {
        const {uri, accessType} = target;
        const requestId = crypto.randomUUID();
        let request: AgentPolicyApprovalRequest | undefined;
        let choice: PolicyChoice;
        let validatedDecision = false;
        try {
            request = this.agentApprovalRequest(requestId, requester, source, uri, accessType, toolCall);
            if (!this.agentDecisionFlow) throw new Error("Authorized super-agent review is unavailable.");
            const reviewed = await this.agentDecisionFlow.askForPolicy(request, signal);
            if (reviewed.status === ReviewerVerdict.ASK_USER) throw new Error("Ancestor review cannot escalate.");
            if (signal?.aborted || this.closing) throw new Error("the pending operation was aborted");
            if (!target.isCurrent()) throw new Error("the operation target changed during review");
            if (!this.isActiveAuthorityPath(source)) throw new Error("the policy authority path is no longer active");
            const resolvedWhilePending = requester.policies.evaluate(uri, accessType)
                ?? oncePolicies.evaluate(uri, accessType);
            if (resolvedWhilePending) {
                this.auditStructuredApproval(request, reviewed, resolvedWhilePending, PolicyApprovalAuditOutcome.SUPERSEDED);
                return resolvedWhilePending;
            }
            const currentResolution = this.resolveAncestorAuthority(requester, uri, accessType);
            if (currentResolution.kind === AncestorResolutionKind.DENIED) {
                this.auditStructuredApproval(request, reviewed, currentResolution.result, PolicyApprovalAuditOutcome.SUPERSEDED);
                return currentResolution.result;
            }
            if (!this.isUnchangedAuthorityPath(source)) {
                throw new Error("the policy authority or request context changed while approval was pending");
            }
            if (
                currentResolution.kind !== AncestorResolutionKind.AUTHORITY
                || currentResolution.value.authorityPrincipal !== source.authorityPrincipal
            ) {
                throw new Error("the approving agent is no longer the nearest covering authority");
            }
            choice = this.validatedAgentChoice(
                reviewed,
                request,
                this.agentApprovalRequest(
                    requestId,
                    requester,
                    currentResolution.value,
                    uri,
                    accessType,
                    toolCall,
                ),
            );
            validatedDecision = true;
        } catch (error) {
            choice = deniedChoice(
                uri,
                accessType,
                `Agent policy approval failed closed: ${errorMessage(error)}`,
            );
        }
        if (validatedDecision && this.isActiveAuthorityPath(source)) {
            if (choice.lifetime === PolicyLifetime.SESSION) {
                this.installApprovalPolicies(source.path.slice(0, -1), choice);
            } else {
                oncePolicies.addStoredPolicies(this.scopedApprovalPolicies(requester, choice, oncePolicies));
            }
        }

        const result = PolicyResult.of({
            resolutionSource: PolicyResolutionSource.NEW_AGENT_DECISION,
            evaluatedUri: uri,
            evaluatedAccessType: accessType,
            matchedPattern: resolveUri(accessType, choice.uri),
            matchedLifetime: choice.lifetime,
            matchedStatus: choice.status,
            matchedReason: choice.reason,
        });
        if (request) {
            this.auditStructuredApproval(
                request,
                choice,
                result,
                validatedDecision ? PolicyApprovalAuditOutcome.DECIDED : PolicyApprovalAuditOutcome.FAILED_CLOSED,
            );
        }
        return result;
    }

    private async askLlmFallback(
        requester: PolicyPrincipal,
        target: PolicyTarget,
        oncePolicies: PolicyEngine,
        toolCall: PolicyToolCallContext,
        signal?: AbortSignal,
    ): Promise<PolicyResult> {
        const {uri, accessType} = target;
        const path = this.pathToRoot(requester);
        const pathSnapshot = this.principalPathSnapshot(path);
        const fallback = this.fallbackSnapshot(accessType);
        const requestId = crypto.randomUUID();
        let request: LlmPolicyApprovalRequest | undefined;
        let choice: PolicyChoice;
        let validatedDecision = false;
        try {
            request = this.llmFallbackApprovalRequest(
                requestId,
                requester,
                path,
                uri,
                accessType,
                toolCall,
                fallback,
            );
            if (!this.agentDecisionFlow) throw new Error("LLM policy review is unavailable.");
            const reviewed = await this.agentDecisionFlow.askForPolicy(request, signal);
            if (signal?.aborted || this.closing) throw new Error("the pending operation was aborted");
            if (!target.isCurrent()) throw new Error("the operation target changed during review");
            const resolvedWhilePending = requester.policies.evaluate(uri, accessType)
                ?? oncePolicies.evaluate(uri, accessType);
            if (resolvedWhilePending) {
                this.auditStructuredApproval(request, reviewed, resolvedWhilePending, PolicyApprovalAuditOutcome.SUPERSEDED);
                return resolvedWhilePending;
            }
            if (
                !this.isActivePrincipalPath(path)
                || !this.isUnchangedPrincipalPath(pathSnapshot)
                || !this.guidance.matches(path, request.guidance)
                || !this.isUnchangedFallback(fallback)
                || this.defaultResponses[fallback.area] !== PolicyFallbackResponse.ask_llm
            ) {
                throw new Error("the ask_llm policy default or request context changed while review was pending");
            }
            if (reviewed.status === ReviewerVerdict.ASK_USER) {
                if (reviewed.accessType !== accessType || reviewed.uri !== uri || reviewed.lifetime !== PolicyLifetime.ONCE
                    || !isPolicyReason(reviewed.reason)) {
                    throw new Error("invalid policy escalation");
                }
                return await this.askUser(requester, target, oncePolicies, toolCall, signal, {
                    request, decision: reviewed,
                });
            }
            choice = this.validatedAgentChoice(
                reviewed,
                request,
                this.llmFallbackApprovalRequest(
                    requestId,
                    requester,
                    path,
                    uri,
                    accessType,
                    toolCall,
                    fallback,
                ),
            );
            validatedDecision = true;
        } catch (error) {
            choice = deniedChoice(
                uri,
                accessType,
                `LLM policy approval failed closed: ${errorMessage(error)}`,
            );
        }

        if (
            validatedDecision
            && this.isActivePrincipalPath(path)
            && this.isUnchangedPrincipalPath(pathSnapshot)
            && this.isUnchangedFallback(fallback)
            && this.defaultResponses[fallback.area] === PolicyFallbackResponse.ask_llm
        ) {
            if (choice.lifetime === PolicyLifetime.SESSION) {
                this.installApprovalPolicies(path, choice);
            } else {
                oncePolicies.addStoredPolicies(this.scopedApprovalPolicies(requester, choice, oncePolicies));
            }
        }

        const result = PolicyResult.of({
            resolutionSource: validatedDecision
                ? PolicyResolutionSource.NEW_DEFAULT_LLM_DECISION
                : PolicyResolutionSource.SYSTEM,
            evaluatedUri: uri,
            evaluatedAccessType: accessType,
            matchedPattern: resolveUri(accessType, choice.uri),
            matchedLifetime: choice.lifetime,
            matchedStatus: choice.status,
            matchedReason: choice.reason,
        });
        if (request) {
            this.auditStructuredApproval(
                request,
                choice,
                result,
                validatedDecision ? PolicyApprovalAuditOutcome.DECIDED : PolicyApprovalAuditOutcome.FAILED_CLOSED,
            );
        }
        return result;
    }

    private principalPathSnapshot(path: PolicyPrincipal[]): PrincipalPathSnapshot {
        return {
            path,
            policyRevisions: path.map((principal) => principal.policyRevision),
            contextRevisions: path.map((principal) => principal.contextRevision),
        };
    }

    private isActiveAuthorityPath(source: AncestorAuthority): boolean {
        return source.path.at(-1) === source.authorityPrincipal
            && this.isActivePrincipalPath(source.path);
    }

    private isUnchangedAuthorityPath(source: AncestorAuthority): boolean {
        return this.isUnchangedPrincipalPath(source)
            && (!source.fallback || this.isUnchangedFallback(source.fallback));
    }

    private fallbackSnapshot(accessType: PolicyAccessType): FallbackSnapshot {
        const area = policyAreaForAccessType(accessType);
        return {area, revision: this.fallbackRevisions[area]};
    }

    private isUnchangedFallback(snapshot: FallbackSnapshot): boolean {
        return this.fallbackRevisions[snapshot.area] === snapshot.revision;
    }

    private isUnchangedPrincipalPath(snapshot: PrincipalPathSnapshot): boolean {
        return snapshot.path.every((principal, index) => (
            principal.policyRevision === snapshot.policyRevisions[index]
            && principal.contextRevision === snapshot.contextRevisions[index]
        ));
    }

    private isUnchangedContextPath(snapshot: PrincipalPathSnapshot): boolean {
        return snapshot.path.every((principal, index) => (
            principal.contextRevision === snapshot.contextRevisions[index]
        ));
    }

    private isActivePrincipalPath(path: PolicyPrincipal[]): boolean {
        for (let index = 0; index < path.length; index++) {
            const principal = path[index]!;
            if (this.principals.get(principal.agentIdentifier) !== principal) return false;
            const parent = path[index + 1];
            if (parent && principal.parentAgentIdentifier !== parent.agentIdentifier) return false;
        }
        return true;
    }

    private agentApprovalRequest(
        requestId: string,
        requester: PolicyPrincipal,
        source: AncestorAuthority,
        uri: string,
        accessType: PolicyAccessType,
        toolCall: PolicyToolCallContext,
    ): AgentPolicyApprovalRequest {
        const sourceScope = resolveUri(accessType, source.authority.matchedPattern);
        const allowedScopes = this.allowedApprovalScopes(uri, accessType, sourceScope);
        if (allowedScopes.length === 0) {
            throw new Error("The approving agent's policy does not cover any valid request scope");
        }
        return {
            ...this.policyRequestContext(requestId, requester, source.path, toolCall),
            reviewSource: PolicyApprovalRoute.ANCESTOR_AUTHORITY,
            approvingAgentIdentifier: source.authorityPrincipal.agentIdentifier,
            uri,
            accessType,
            authority: source.authority,
            allowedScopes,
            allowedLifetimes: allowedAgentLifetimes(source.authority.matchedLifetime),
        };
    }

    private llmFallbackApprovalRequest(
        requestId: string,
        requester: PolicyPrincipal,
        path: PolicyPrincipal[],
        uri: string,
        accessType: PolicyAccessType,
        toolCall: PolicyToolCallContext,
        fallback: FallbackSnapshot,
    ): LlmPolicyApprovalRequest {
        const sourceScope = fallbackScope(accessType);
        const allowedScopes = this.allowedApprovalScopes(uri, accessType, sourceScope);
        if (allowedScopes.length === 0) {
            throw new Error("The ask_llm policy default did not produce a valid request scope");
        }
        const guidance = this.guidance.forPath(path);
        return {
            ...this.policyRequestContext(requestId, requester, path, toolCall),
            reviewSource: PolicyApprovalRoute.POLICY_DEFAULT_ASK_LLM,
            approvingAgentIdentifier: this.rootAgentIdentifier,
            policyArea: fallback.area,
            fallbackRevision: fallback.revision,
            guidance,
            uri,
            accessType,
            allowedScopes,
            // SESSION installs along the entire ancestry. Never promote branch advice into a parent rule.
            allowedLifetimes: guidance.length ? [PolicyLifetime.ONCE] : [PolicyLifetime.ONCE, PolicyLifetime.SESSION],
        };
    }

    private allowedApprovalScopes(
        uri: string,
        accessType: PolicyAccessType,
        sourceScope: string,
    ): string[] {
        const hierarchy = policyScopeHierarchy(uri, accessType, MAX_AGENT_POLICY_SCOPES);
        const universal = sourceScope === UNIVERSAL_NETWORK_POLICY_PATTERN;
        if (!universal && !hierarchy.includes(sourceScope)) {
            hierarchy.push(sourceScope);
        }
        return boundedPolicyScopes(
            hierarchy
                .filter((scope) => policyScopeCovers(accessType, sourceScope, scope))
                .map((scope) => resolveUri(accessType, scope)),
            universal ? undefined : sourceScope,
        );
    }

    private installApprovalPolicies(principals: readonly PolicyPrincipal[], choice: PolicyChoice): void {
        // Snapshot every recipient before installing anything: a new ancestor allow
        // must not hide an exception while computing a descendant's derived grant.
        const grants = principals.map((principal) => ({
            principal,
            policies: this.scopedApprovalPolicies(principal, {
                ...choice,
                lifetime: principal.agentIdentifier === this.rootAgentIdentifier
                    ? choice.lifetime
                    : PolicyLifetime.SESSION,
            }),
        }));
        for (const {principal, policies} of grants) this.addPrincipalStoredPolicies(principal, policies);
    }

    /** Preserve narrower ancestry rules with their original layer precedence and allow holes. */
    private scopedApprovalPolicies(
        principal: PolicyPrincipal,
        choice: PolicyChoice,
        oncePolicies?: PolicyEngine,
    ): Policy[] {
        // Only the new choice is resolved; copied scopes already identify stored authority.
        const policy = policyFromChoice(choice);
        const policies = [policy];
        if (choice.status !== PolicyResponse.ALLOWED) return policies;

        const accessType = choice.accessType;
        const grantedScope = policy.pattern;
        // Recipient-owned rules remain in place, including their original lifetimes.
        // ONCE rules also precede ancestors, but must never become session authority.
        const nearerLayers = [principal.policies.allPolicies()];
        if (oncePolicies) nearerLayers.push(oncePolicies.allPolicies());
        for (const ancestor of this.pathToRoot(principal).slice(1)) {
            const layer = ancestor.policies.allPolicies();
            for (const policy of layer) {
                const status = policy.info[accessType];
                if (!status
                    || policy.pattern === grantedScope
                    || !policyScopeCovers(accessType, grantedScope, policy.pattern)
                    || nearerLayers.some((nearer) => nearer.some((rule) => (
                        rule.info[accessType] && policyScopeCovers(accessType, rule.pattern, policy.pattern)
                    )))) continue;
                policies.push({
                    pattern: policy.pattern,
                    info: {[accessType]: {...status, lifetime: choice.lifetime}},
                });
            }
            // Rules in the same layer use specificity, not ancestry precedence.
            nearerLayers.push(layer);
        }
        return policies;
    }

    private policyRequestContext(
        requestId: string,
        requester: PolicyPrincipal,
        path: PolicyPrincipal[],
        toolCall: PolicyToolCallContext,
    ): PolicyApprovalRequestContext {
        return {
            requestId,
            requestingAgentIdentifier: requester.agentIdentifier,
            ancestry: path.slice().reverse().map((principal) => ({
                agentIdentifier: principal.agentIdentifier,
                role: principal.context.role,
                task: principal.context.task,
            })),
            toolCall: {...toolCall},
        };
    }

    private auditStructuredApproval(
        request: AgentPolicyApprovalRequest,
        choice: ReviewerDecision | PolicyChoice,
        result: PolicyResult,
        outcome: PolicyApprovalAuditOutcome,
    ): void {
        const authority: PolicyApprovalAuditRecord["authority"] =
            request.reviewSource === PolicyApprovalRoute.ANCESTOR_AUTHORITY
                ? {
                    kind: request.reviewSource,
                    scope: request.authority.matchedPattern,
                    lifetime: request.authority.matchedLifetime,
                    status: request.authority.matchedStatus,
                    reason: request.authority.matchedReason,
                    resolutionSource: request.authority.resolutionSource,
                }
                : {
                    kind: request.reviewSource,
                    policyArea: request.policyArea,
                    fallbackRevision: request.fallbackRevision,
                };
        this.appendApprovalAudit({
            version: 1,
            timestamp: new Date().toISOString(),
            sessionIdentifier: this.rootAgentIdentifier,
            requestId: request.requestId,
            route: request.reviewSource,
            outcome,
            requester: {
                agentIdentifier: request.requestingAgentIdentifier,
                ancestry: request.ancestry.map((agent) => ({...agent})),
            },
            routingOwner: request.approvingAgentIdentifier,
            operation: {
                target: request.uri,
                accessType: request.accessType,
                toolCall: {...request.toolCall},
            },
            authority,
            decision: auditDecision(choice),
            result: auditResult(result),
        });
    }

    private auditUserApproval(
        context: PolicyApprovalRequestContext,
        uri: string,
        accessType: PolicyAccessType,
        choice: PolicyChoice,
        result: PolicyResult,
        outcome: PolicyApprovalAuditOutcome,
    ): void {
        this.appendApprovalAudit({
            version: 1,
            timestamp: new Date().toISOString(),
            sessionIdentifier: this.rootAgentIdentifier,
            requestId: context.requestId,
            route: PolicyApprovalRoute.USER,
            ...(context.escalation && {escalation: {
                question: context.escalation.question,
                guided: outcome === PolicyApprovalAuditOutcome.DECIDED && !!choice.guide,
                slip: choice.guide?.slip,
            }}),
            outcome,
            requester: {
                agentIdentifier: context.requestingAgentIdentifier,
                ancestry: context.ancestry.map((agent) => ({...agent})),
            },
            routingOwner: "user",
            operation: {
                target: uri,
                accessType,
                toolCall: {...context.toolCall},
            },
            decision: auditDecision(choice),
            result: auditResult(result),
        });
    }

    private appendApprovalAudit(record: PolicyApprovalAuditRecord): void {
        try {
            this.approvalAudit?.append(boundedPolicyApprovalAuditRecord(record));
        } catch {
            // Approval logging is best-effort and must not change the policy decision.
        }
    }

    private validatedAgentChoice(
        decision: ReviewerDecision,
        original: AgentPolicyApprovalRequest,
        current: AgentPolicyApprovalRequest,
    ): PolicyChoice {
        const {uri, accessType, status, lifetime, reason} = decision;
        if (accessType !== original.accessType || accessType !== current.accessType) {
            throw new Error("the access type did not match the pending operation");
        }
        if (status !== ReviewerVerdict.ALLOWED && status !== ReviewerVerdict.DENIED) {
            throw new Error("the response was unsupported");
        }
        let scope = uri;
        for (const request of [original, current]) {
            scope = resolveUri(accessType, scope);
            if (!request.allowedScopes.includes(scope)) {
                throw new Error("the selected scope exceeded the approving agent's authority");
            }
            if (!request.allowedLifetimes.includes(lifetime)) {
                throw new Error("the selected lifetime exceeded the approving agent's authority");
            }
        }
        return {
            uri: scope,
            accessType,
            status: status === ReviewerVerdict.ALLOWED ? PolicyResponse.ALLOWED : PolicyResponse.DENIED,
            lifetime,
            reason: boundedText(reason, 2_000) || "Agent policy approver supplied no reason.",
        };
    }

    private async askUser(
        requester: PolicyPrincipal,
        target: PolicyTarget,
        oncePolicies: PolicyEngine,
        toolCall: PolicyToolCallContext,
        signal?: AbortSignal,
        escalation?: ReviewerEscalation,
    ): Promise<PolicyResult> {
        const deadline = new PolicyApprovalDeadline(this.userApprovalTimeoutMilliseconds, {
            signal,
            subject: "User policy approval",
        });
        try {
            return await this.resolveUserApproval(
                requester, target, oncePolicies, toolCall, deadline, escalation,
            );
        } catch (error) {
            if (!escalation) throw error;
            const result = failedClosedResult(target.uri, target.accessType, "Unable to complete reviewer escalation.");
            this.auditStructuredApproval(escalation.request, escalation.decision, result, PolicyApprovalAuditOutcome.FAILED_CLOSED);
            return result;
        } finally {
            deadline.dispose();
        }
    }

    private async resolveUserApproval(
        requester: PolicyPrincipal,
        target: PolicyTarget,
        oncePolicies: PolicyEngine,
        toolCall: PolicyToolCallContext,
        deadline: PolicyApprovalDeadline,
        escalation?: ReviewerEscalation,
    ): Promise<PolicyResult> {
        const {uri, accessType} = target;
        const signal = deadline.signal;
        const path = this.pathToRoot(requester);
        const pathSnapshot = this.principalPathSnapshot(path);
        const fallback = this.fallbackSnapshot(accessType);
        const requestContext = this.policyRequestContext(
            escalation?.request.requestId ?? crypto.randomUUID(),
            requester,
            path,
            toolCall,
        );
        const expected = escalation ? PolicyFallbackResponse.ask_llm : PolicyFallbackResponse.ask_user;
        const routeActive = () => this.isUnchangedFallback(fallback)
            && this.defaultResponses[fallback.area] === expected
            && (!escalation || this.guidance.retains(escalation.request.guidance));
        let promptStarted = false;
        if (escalation) requestContext.escalation = {question: escalation.decision.reason.trim(), canGuide: false};
        const complete = async (choice: PolicyChoice, failure?: string) => {
            deadline.expireIfOverdue();
            if (escalation && !promptStarted) {
                const result = failedClosedResult(uri, accessType, userApprovalInactiveReason(signal));
                this.auditStructuredApproval(escalation.request, escalation.decision, result, PolicyApprovalAuditOutcome.FAILED_CLOSED);
                return result;
            }
            if (failure) {
                const result = failedClosedResult(uri, accessType, failure);
                this.auditUserApproval(requestContext, uri, accessType, choice, result, PolicyApprovalAuditOutcome.FAILED_CLOSED);
                return result;
            }
            return this.completeUserApproval(
                requester,
                uri,
                accessType,
                oncePolicies,
                path,
                pathSnapshot,
                routeActive() && target.isCurrent(),
                requestContext,
                choice,
                signal,
            );
        };

        return this.decisionFlow.resolveQueuedPolicy(
            uri,
            accessType,
            {
                beforePrompt: () => {
                    deadline.expireIfOverdue();
                    const active = routeActive();
                    const result = !target.isCurrent() || (escalation && !active)
                        ? failedClosedResult(uri, accessType, "Pending policy request is no longer active.")
                        : this.queuedUserApprovalResolution(
                            requester, uri, accessType, oncePolicies, path, pathSnapshot, active, signal,
                        );
                    promptStarted = !result;
                    if (result && escalation) {
                        // No human was prompted. Record the reviewer's request, not a fictional user decision.
                        this.auditStructuredApproval(escalation.request, escalation.decision, result,
                            result.resolutionSource === PolicyResolutionSource.SYSTEM
                                ? PolicyApprovalAuditOutcome.FAILED_CLOSED
                                : PolicyApprovalAuditOutcome.SUPERSEDED);
                    } else if (requestContext.escalation) {
                        requestContext.escalation.canGuide = this.guidance.canAdd(requester.agentIdentifier, uri);
                    }
                    return result;
                },
                complete,
            },
            signal,
            requestContext,
        );
    }

    private queuedUserApprovalResolution(
        requester: PolicyPrincipal,
        uri: string,
        accessType: PolicyAccessType,
        oncePolicies: PolicyEngine,
        path: PolicyPrincipal[],
        pathSnapshot: PrincipalPathSnapshot,
        routeActive: boolean,
        signal?: AbortSignal,
    ): PolicyResult | undefined {
        if (signal?.aborted || this.closing || !this.isActivePrincipalPath(path)) {
            return failedClosedResult(uri, accessType, userApprovalInactiveReason(signal));
        }

        const local = requester.policies.evaluate(uri, accessType);
        if (local) return local;
        if (requester.agentIdentifier === this.rootAgentIdentifier) {
            const automatedFallback = this.rootFallbackPolicies.evaluate(uri, accessType);
            if (automatedFallback) return systemFallbackResult(automatedFallback);
        }
        const once = oncePolicies.evaluate(uri, accessType);
        if (once) return once;

        const ancestor = this.resolveAncestorAuthority(requester, uri, accessType);
        if (ancestor.kind === AncestorResolutionKind.DENIED) return ancestor.result;
        if (ancestor.kind === AncestorResolutionKind.AUTHORITY) {
            return failedClosedResult(uri, accessType, "Policy authority changed while approval was queued.");
        }
        // Unrelated policy revisions must not reject this request; re-resolving the
        // relevant target and checking context/fallback is the authority check.
        if (!this.isUnchangedContextPath(pathSnapshot) || !routeActive) {
            return failedClosedResult(uri, accessType, "User policy approval is no longer active.");
        }
        return undefined;
    }

    private completeUserApproval(
        requester: PolicyPrincipal,
        uri: string,
        accessType: PolicyAccessType,
        oncePolicies: PolicyEngine,
        path: PolicyPrincipal[],
        pathSnapshot: PrincipalPathSnapshot,
        routeActive: boolean,
        requestContext: PolicyApprovalRequestContext,
        choice: PolicyChoice,
        signal?: AbortSignal,
    ): PolicyResult {
        if (
            signal?.aborted
            || this.closing
            || !this.isActivePrincipalPath(path)
            || !this.isUnchangedContextPath(pathSnapshot)
            || !routeActive
        ) {
            const result = failedClosedResult(uri, accessType, userApprovalInactiveReason(signal));
            this.auditUserApproval(requestContext, uri, accessType, choice, result, PolicyApprovalAuditOutcome.FAILED_CLOSED);
            return result;
        }
        if (requestContext.escalation && (
            !isPolicyReason(choice.reason, choice.lifetime)
            || ![PolicyResponse.ALLOWED, PolicyResponse.DENIED].includes(choice.status)
            || (choice.guide && (choice.lifetime !== PolicyLifetime.ONCE || !requestContext.escalation.canGuide
                || !this.guidance.canAdd(requester.agentIdentifier, uri)))
        )) {
            const result = failedClosedResult(uri, accessType, "Reviewer escalation cancelled or invalid human response.");
            this.auditUserApproval(requestContext, uri, accessType, choice, result, PolicyApprovalAuditOutcome.FAILED_CLOSED);
            return result;
        }
        if ((requestContext.escalation || isFilesystemAccess(accessType)) && (choice.accessType !== accessType
            || !policyScopeHierarchy(uri, accessType).includes(choice.uri)
            || !userPolicyLifetimes(accessType).includes(choice.lifetime))) {
            const result = failedClosedResult(uri, accessType, isFilesystemAccess(accessType)
                ? "Invalid filesystem approval type, scope, or lifetime." : "Invalid network approval type, scope, or lifetime.");
            this.auditUserApproval(requestContext, uri, accessType, choice, result, PolicyApprovalAuditOutcome.FAILED_CLOSED);
            return result;
        }
        const resolvedWhilePending = requester.policies.evaluate(uri, accessType)
            ?? oncePolicies.evaluate(uri, accessType);
        if (resolvedWhilePending) {
            // Never turn a human refusal into a grant. Do not overwrite the concurrent rule either.
            if (choice.status === PolicyResponse.DENIED && resolvedWhilePending.matchedStatus === PolicyResponse.ALLOWED) {
                const result = failedClosedResult(uri, accessType, "Human denial conflicts with a concurrent approval.");
                this.auditUserApproval(requestContext, uri, accessType, choice, result, PolicyApprovalAuditOutcome.FAILED_CLOSED);
                return result;
            }
            this.auditUserApproval(
                requestContext,
                uri,
                accessType,
                choice,
                resolvedWhilePending,
                PolicyApprovalAuditOutcome.SUPERSEDED,
            );
            return resolvedWhilePending;
        }
        const ancestor = this.resolveAncestorAuthority(requester, uri, accessType);
        if (ancestor.kind === AncestorResolutionKind.DENIED) {
            this.auditUserApproval(requestContext, uri, accessType, choice, ancestor.result, PolicyApprovalAuditOutcome.SUPERSEDED);
            return ancestor.result;
        }
        if (ancestor.kind === AncestorResolutionKind.AUTHORITY) {
            const result = failedClosedResult(uri, accessType, "Policy authority changed while approval was pending.");
            this.auditUserApproval(requestContext, uri, accessType, choice, result, PolicyApprovalAuditOutcome.FAILED_CLOSED);
            return result;
        }
        if (isPersistedLifetime(choice.lifetime)) {
            try {
                this.database.upsertPolicies([policyFromChoice(choice)]);
            } catch {
                const result = failedClosedResult(uri, accessType, "Unable to save the selected user policy.");
                this.auditUserApproval(requestContext, uri, accessType, choice, result, PolicyApprovalAuditOutcome.FAILED_CLOSED);
                return result;
            }
        }
        if (choice.lifetime === PolicyLifetime.ONCE) {
            oncePolicies.addStoredPolicies(this.scopedApprovalPolicies(requester, choice, oncePolicies));
        } else {
            this.installApprovalPolicies(path, choice);
        }

        if (requestContext.escalation && choice.guide) {
            this.guidance.add({
                agentIdentifier: requester.agentIdentifier,
                accessType,
                target: uri,
                scope: choice.uri,
                status: choice.status,
                reason: choice.reason,
                slip: choice.guide.slip,
            });
        }

        const effectiveLifetime = requester.agentIdentifier !== this.rootAgentIdentifier
            && choice.lifetime !== PolicyLifetime.ONCE
            ? PolicyLifetime.SESSION
            : choice.lifetime;

        const result = PolicyResult.of({
            resolutionSource: PolicyResolutionSource.NEW_USER_DECISION,
            evaluatedUri: uri,
            evaluatedAccessType: accessType,
            matchedPattern: resolveUri(accessType, choice.uri),
            matchedLifetime: effectiveLifetime,
            matchedStatus: choice.status,
            matchedReason: choice.reason,
        });
        this.auditUserApproval(requestContext, uri, accessType, choice, result, PolicyApprovalAuditOutcome.DECIDED);
        return result;
    }

    private pathToRoot(principal: PolicyPrincipal): PolicyPrincipal[] {
        const path = [principal];
        let current = principal;
        while (current.parentAgentIdentifier) {
            current = this.requirePrincipal(current.parentAgentIdentifier);
            path.push(current);
        }
        return path;
    }

    private addPrincipalStoredPolicies(principal: PolicyPrincipal, policies: Policy[]): void {
        principal.policies.addStoredPolicies(policies);
        principal.policyRevision++;
        if (filesystemPolicies(policies).length > 0) this.notifyNativeFilesystemPolicyBase(principal);
    }

    private inheritedPolicySnapshot(
        parent: PolicyPrincipal,
        inheritedAreas: readonly PolicyArea[],
    ): Policy[] {
        const accessTypes = new Set(
            [...new Set(inheritedAreas)].flatMap((area) => policyAreaAccessTypes(area)),
        );
        if (accessTypes.size === 0) return [];

        return this.effectivePolicies(parent)
            .map((policy) => ({
                pattern: policy.pattern,
                info: Object.fromEntries(
                    Object.entries(policy.info)
                        .filter(([, status]) => status && accessTypes.has(status.accessType))
                        .map(([accessType, status]) => [
                            accessType,
                            status ? {...status, lifetime: PolicyLifetime.SESSION} : status,
                        ]),
                ),
            }))
            .filter((policy) => Object.keys(policy.info).length > 0);
    }

    private effectivePolicies(principal: PolicyPrincipal): Policy[] {
        if (principal.agentIdentifier !== this.rootAgentIdentifier) return principal.policies.allPolicies();
        const effective = new PolicyEngine();
        effective.addStoredPolicies(this.rootFallbackPolicies.allPolicies());
        effective.addStoredPolicies(principal.policies.allPolicies());
        return effective.allPolicies();
    }

    private requirePrincipal(agentIdentifier: string): PolicyPrincipal {
        const principal = this.principals.get(agentIdentifier);
        if (!principal) throw new Error(`No agent registered with this identifier: ${agentIdentifier}`);
        return principal;
    }

    private setFallbacks(): void {
        for (const [area, response] of Object.entries(this.defaultResponses)) {
            this.setFallback(area as PolicyArea, response);
        }
    }

    private setFallback(area: PolicyArea, response: PolicyFallbackResponse): void {
        const accessTypes = policyAreaAccessTypes(area);
        const pattern = fallbackScope(accessTypes[0]!);
        const status = policyStatus(response);
        const affectsFilesystem = accessTypes.some(isFilesystemAccess);
        if (!status) {
            this.rootFallbackPolicies.removePolicies([{uri: pattern, accessTypes: [...accessTypes]}]);
            if (affectsFilesystem) {
                this.notifyNativeFilesystemPolicyBase(this.requirePrincipal(this.rootAgentIdentifier));
            }
            return;
        }

        const policy: Policy = {pattern, info: {}};
        for (const accessType of accessTypes) {
            policy.info[accessType] = {
                accessType,
                lifetime: PolicyLifetime.SESSION,
                status,
                reason: "Automated fallback",
            } satisfies PolicyStatus;
        }
        this.rootFallbackPolicies.addPolicies([policy]);
        if (affectsFilesystem) {
            this.notifyNativeFilesystemPolicyBase(this.requirePrincipal(this.rootAgentIdentifier));
        }
    }
}

function filesystemPolicies(policies: Policy[]): Policy[] {
    return policies
        .map((policy) => ({
            pattern: policy.pattern,
            info: Object.fromEntries(
                Object.entries(policy.info).filter(([accessType]) => (
                    isFilesystemAccess(accessType)
                )),
            ),
        }))
        .filter((policy) => Object.keys(policy.info).length > 0);
}

function policyFromChoice(choice: PolicyChoice): Policy {
    return {
        pattern: resolveUri(choice.accessType, choice.uri),
        info: {
            [choice.accessType]: PolicyEngine.createStatus(
                choice.accessType,
                choice.lifetime,
                choice.status,
                choice.reason,
            ),
        },
    };
}

function auditDecision(choice: ReviewerDecision | PolicyChoice): PolicyApprovalAuditRecord["decision"] {
    return {
        scope: choice.uri,
        lifetime: choice.lifetime,
        status: ReviewerVerdict[choice.status],
        reason: choice.reason,
    };
}

function auditResult(result: PolicyResult): PolicyApprovalAuditRecord["result"] {
    return {
        scope: result.matchedPattern,
        lifetime: result.matchedLifetime,
        status: result.matchedStatus,
        reason: result.matchedReason,
        resolutionSource: result.resolutionSource,
    };
}

function failedClosedResult(
    uri: string,
    accessType: PolicyAccessType,
    reason: string,
): PolicyResult {
    return PolicyResult.of({
        resolutionSource: PolicyResolutionSource.SYSTEM,
        evaluatedUri: uri,
        evaluatedAccessType: accessType,
        matchedPattern: uri,
        matchedLifetime: PolicyLifetime.ONCE,
        matchedStatus: PolicyResponse.DENIED,
        matchedReason: reason,
    });
}

function userApprovalInactiveReason(signal?: AbortSignal): string {
    return signal?.reason instanceof PolicyApprovalTimeoutError
        ? signal.reason.message
        : "User policy approval is no longer active.";
}

function deniedChoice(
    uri: string,
    accessType: PolicyAccessType,
    reason: string,
): PolicyChoice {
    return {
        uri,
        accessType,
        lifetime: PolicyLifetime.ONCE,
        status: PolicyResponse.DENIED,
        reason,
    };
}

function boundedPolicyScopes(scopes: string[], requiredScope?: string): string[] {
    const selected: string[] = [];
    const requiredChars = requiredScope?.length ?? 0;
    let selectedChars = 0;
    for (const scope of scopes) {
        if (scope === requiredScope || selected.includes(scope)) continue;
        if (selected.length >= MAX_AGENT_POLICY_SCOPES - (requiredScope ? 1 : 0)) break;
        if (selectedChars + scope.length + requiredChars > MAX_AGENT_POLICY_SCOPE_CHARS) continue;
        selected.push(scope);
        selectedChars += scope.length;
    }
    if (requiredScope && !selected.includes(requiredScope)) selected.push(requiredScope);
    return selected;
}

function allowedAgentLifetimes(source: PolicyLifetime): PolicyLifetime[] {
    return source === PolicyLifetime.ONCE
        ? [PolicyLifetime.ONCE]
        : [PolicyLifetime.ONCE, PolicyLifetime.SESSION];
}

function normalizedPrincipalContext(context: PolicyPrincipalContext): PolicyPrincipalContext {
    return {
        role: boundedText(context.role, 120) || "Agent",
        task: boundedText(context.task, 4_000) || "Unspecified work",
    };
}

function normalizedToolCallContext(context: PolicyToolCallContext): PolicyToolCallContext {
    return {
        toolCallId: boundedOptionalText(context.toolCallId, 500),
        toolName: boundedOptionalText(context.toolName, 120),
        command: boundedOptionalText(context.command, 8_000),
        purpose: boundedOptionalText(context.purpose, 500),
    };
}

function boundedOptionalText(value: string | undefined, maximum: number): string | undefined {
    if (value === undefined) return undefined;
    return boundedText(value, maximum) || undefined;
}

function boundedText(value: unknown, maximum: number): string {
    if (typeof value !== "string") return "";
    return value.length <= maximum ? value : `${value.slice(0, maximum - 1)}…`;
}

function initialFallbackRevisions(): Record<PolicyArea, number> {
    return Object.fromEntries(POLICY_AREAS.map((area) => [area, 0])) as Record<PolicyArea, number>;
}

function fallbackScope(accessType: PolicyAccessType): string {
    return isFilesystemAccess(accessType)
        ? "/"
        : UNIVERSAL_NETWORK_POLICY_PATTERN;
}

function policyStatus(response: PolicyFallbackResponse): PolicyResponse | null {
    switch (response) {
        case PolicyFallbackResponse.allow:
            return PolicyResponse.ALLOWED;
        case PolicyFallbackResponse.deny:
            return PolicyResponse.DENIED;
        default:
            return null;
    }
}

function systemFallbackResult(result: PolicyResult): PolicyResult {
    return PolicyResult.of({
        evaluatedUri: result.evaluatedUri,
        evaluatedAccessType: result.evaluatedAccessType,
        matchedPattern: result.matchedPattern,
        matchedLifetime: result.matchedLifetime,
        matchedStatus: result.matchedStatus,
        matchedReason: result.matchedReason,
        resolutionSource: PolicyResolutionSource.SYSTEM,
    });
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

export default PolicyRuntime;
