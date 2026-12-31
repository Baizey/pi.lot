import {MAX_GLOBAL_POLICY_REASON_BYTES, type PolicyAccessType, PolicyLifetime, type PolicyResponse} from "./types.js";

export const MAX_POLICY_REASON_LENGTH = 2_000;

export function isPolicyReason(text: unknown, lifetime?: PolicyLifetime): text is string {
    return typeof text === "string" && !!text.trim() && text.length <= MAX_POLICY_REASON_LENGTH
        && (lifetime !== PolicyLifetime.GLOBAL || Buffer.byteLength(text) <= MAX_GLOBAL_POLICY_REASON_BYTES)
        && !/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}\p{Surrogate}\u2028\u2029]/u.test(text);
}

/** A human explanation, never a rule. The operation fields anchor the explanation to its original use. */
export type PolicyGuideline = Readonly<{
    agentIdentifier: string;
    accessType: PolicyAccessType;
    target: string;
    scope: string;
    status: PolicyResponse;
    reason: string;
    slip?: string;
}>;

// Keep complete precedents. Never silently evict an earlier restriction to make room for an allow.
const MAX_ENTRIES = 24;
const MAX_GUIDANCE_BYTES = 32_000;
type AgentPath = readonly {agentIdentifier: string}[];

export class PolicyGuidance {
    private entries: PolicyGuideline[] = [];

    canAdd(agentIdentifier: string, target: string): boolean {
        // Reserve a complete worst-case answer (3 UTF-8 bytes per plain-text code unit),
        // a scope as long as the target and room for the name and JSON field labels.
        const reserved = Buffer.byteLength(JSON.stringify([agentIdentifier, target, target]))
            + 3 * MAX_POLICY_REASON_LENGTH + 512;
        return this.entries.length < MAX_ENTRIES
            && Buffer.byteLength(JSON.stringify(this.entries, null, 2)) + reserved <= MAX_GUIDANCE_BYTES;
    }

    list(): readonly PolicyGuideline[] {
        return this.entries.slice();
    }

    matches(path: AgentPath, snapshot: readonly PolicyGuideline[]): boolean {
        const current = this.forPath(path);
        return current.length === snapshot.length && current.every((item, index) => snapshot[index] === item);
    }

    // New entries do not invalidate a human prompt. Revoking its supporting context does.
    retains(snapshot: readonly PolicyGuideline[]): boolean {
        return snapshot.every(entry => this.entries.includes(entry));
    }

    forPath(path: AgentPath): PolicyGuideline[] {
        return this.entries.filter(entry => path.some(agent => agent.agentIdentifier === entry.agentIdentifier));
    }

    add(entry: PolicyGuideline): void {
        if (!this.canAdd(entry.agentIdentifier, entry.target)) throw new Error("Session policy guidance is full.");
        this.entries.push(Object.freeze(entry));
    }

    remove(entry: PolicyGuideline): boolean {
        const index = this.entries.indexOf(entry);
        if (index < 0) return false;
        this.entries.splice(index, 1);
        return true;
    }

    clear(): void {
        this.entries = [];
    }

    release(agentIdentifier: string): void {
        this.entries = this.entries.filter(entry => entry.agentIdentifier !== agentIdentifier);
    }
}
