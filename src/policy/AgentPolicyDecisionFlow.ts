import type {PolicyGuideline} from "./PolicyGuidance.js";
import {
    type PolicyAccessType,
    type PolicyArea,
    type PolicyLifetime,
    PolicyResponse,
    type PolicyResult,
} from "./types.js";

export type PolicyPrincipalContext = {
    role: string;
    task: string;
};

export type PolicyToolCallContext = {
    toolCallId?: string;
    toolName?: string;
    command?: string;
    purpose?: string;
};

export interface PolicyApprovalAgentContext extends PolicyPrincipalContext {
    agentIdentifier: string;
}

export type PolicyApprovalRequestContext = {
    requestId: string;
    requestingAgentIdentifier: string;
    ancestry: PolicyApprovalAgentContext[];
    toolCall: PolicyToolCallContext;
    escalation?: {question: string; canGuide: boolean};
};

export enum PolicyApprovalRoute {
    USER = "USER",
    ANCESTOR_AUTHORITY = "ANCESTOR_AUTHORITY",
    POLICY_DEFAULT_ASK_LLM = "POLICY_DEFAULT_ASK_LLM",
}

interface ReviewRequest extends PolicyApprovalRequestContext {
    approvingAgentIdentifier: string;
    uri: string;
    accessType: PolicyAccessType;
    allowedScopes: string[];
    allowedLifetimes: PolicyLifetime[];
}

export interface LlmPolicyApprovalRequest extends ReviewRequest {
    reviewSource: PolicyApprovalRoute.POLICY_DEFAULT_ASK_LLM;
    policyArea: PolicyArea;
    fallbackRevision: number;
    guidance: readonly PolicyGuideline[];
}

interface AncestorPolicyApprovalRequest extends ReviewRequest {
    reviewSource: PolicyApprovalRoute.ANCESTOR_AUTHORITY;
    authority: PolicyResult;
}

export type AgentPolicyApprovalRequest = LlmPolicyApprovalRequest | AncestorPolicyApprovalRequest;

// Only the reviewer can ask for clarification. Persisted PolicyResponse stays strictly binary.
export enum ReviewerVerdict {
    ALLOWED = PolicyResponse.ALLOWED,
    DENIED = PolicyResponse.DENIED,
    ASK_USER = "ASK_USER",
}

export interface ReviewerDecision {
    uri: string;
    accessType: PolicyAccessType;
    lifetime: PolicyLifetime;
    status: ReviewerVerdict;
    reason: string;
}

export interface AgentPolicyDecisionFlow {
    askForPolicy(
        request: AgentPolicyApprovalRequest,
        signal?: AbortSignal,
    ): Promise<ReviewerDecision>;
}
