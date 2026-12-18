import {DreamSubmissionFailure} from "./DreamAgent.js";
import {DreamRejected, type DreamReading} from "./DreamEditor.js";
import {MemoryAgentTimeout, SessionTooLarge} from "./MemoryAgent.js";
import {HistoryUnavailable, type HistorySession} from "./MemoryHistory.js";
import {PrivateSourceError} from "./MemoryStore.js";

export type DreamDeferral =
    | {kind: "oversized" | "skipped"}
    | {kind: "failed"; failure: "timeout"; reason: `${MemoryAgentTimeout["phase"]} timeout`}
    | {kind: "failed"; failure: "submission"; reason: DreamSubmissionFailure["reason"]; issues?: string[]}
    | {kind: "rejected"; reason: DreamRejected["reason"]};

export function dreamDeferral(error: unknown): DreamDeferral | undefined {
    if (error instanceof MemoryAgentTimeout) return {kind: "failed", failure: "timeout", reason: `${error.phase} timeout`};
    if (error instanceof DreamSubmissionFailure) {
        return {kind: "failed", failure: "submission", reason: error.reason, issues: error.issues};
    }
    if (error instanceof DreamRejected) return {kind: "rejected", reason: error.reason};
    if (error instanceof PrivateSourceError) return {kind: "rejected", reason: "private source"};
    if (error instanceof SessionTooLarge || (error instanceof HistoryUnavailable && error.tooLarge)) return {kind: "oversized"};
    if (error instanceof HistoryUnavailable) return {kind: "skipped"};
}

/** A bounded lookahead window. Only the chronological writer advances it, after finishing
 * the previous session. Even a fast reader cannot buffer the rest of the backlog. */
export class DreamReaders {
    private readonly controller = new AbortController();
    readonly signal: AbortSignal;
    private readonly pending = new Map<string, Promise<DreamReading>>();
    private next = 0;

    constructor(
        private readonly sessions: HistorySession[],
        private readonly limit: number,
        signal: AbortSignal,
        private readonly extract: (session: HistorySession, signal: AbortSignal) => Promise<DreamReading>,
    ) {
        this.signal = AbortSignal.any([signal, this.controller.signal]);
    }

    async take(session: HistorySession): Promise<DreamReading> {
        this.signal.throwIfAborted();
        while (this.pending.size < this.limit && this.next < this.sessions.length) {
            const candidate = this.sessions[this.next];
            // A fork must observe its parent's committed checkpoints before classifying evidence.
            if (candidate.parentId && this.pending.has(candidate.parentId)) break;
            const task = this.extract(candidate, this.signal);
            // Observe every rejection now. Local deferrals are handled in order by the writer;
            // a fatal error interrupts the whole window even if the oldest read is still busy.
            void task.catch(error => {
                if (!dreamDeferral(error)) this.controller.abort(error);
            });
            this.pending.set(candidate.sessionId, task);
            this.next++;
        }
        try {
            const reading = await this.pending.get(session.sessionId)!;
            this.signal.throwIfAborted();
            return reading;
        } finally {
            this.pending.delete(session.sessionId);
        }
    }

    async close(): Promise<void> {
        this.controller.abort();
        await Promise.allSettled(this.pending.values());
        this.pending.clear();
    }
}
