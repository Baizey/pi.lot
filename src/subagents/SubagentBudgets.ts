import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";

/** Each retained-conversation turn gets a fresh, approval-aware execution budget. */
export const DEFAULT_SUBAGENT_TIMEOUT_SECONDS = 86_400;
export const MAX_SUBAGENT_TIMEOUT_SECONDS = 86_400;

/** Queueing, idle time, and approval waits all consume the fixed conversation lifetime. */
export const SUBAGENT_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

/** The coordinator owns both timers. A retained session reads the active turn's budget. */
export type SubagentTimeBudget = {conversationExpiresAt: number; remainingTurnMs(): number | undefined};

/** Append readings at natural boundaries so previous provider requests remain valid prefixes. */
export function registerSubagentClock(pi: ExtensionAPI, budget: SubagentTimeBudget, timeoutSeconds: number): void {
    let previousReading: string | undefined;
    const sample = () => {
        const remainingMs = budget.remainingTurnMs();
        if (remainingMs === undefined) return;
        const now = Date.now();
        let reading = `~${formatDuration(remainingMs)} execution time remaining on this ${timeoutSeconds}s turn`
            + " (approval waits pause the timer).";
        const lifetimeMs = Math.max(0, budget.conversationExpiresAt - now);
        if (lifetimeMs < remainingMs) {
            reading += ` Conversation expires in ~${formatDuration(lifetimeMs)} of wall time.`;
        }
        if (reading === previousReading) return;
        previousReading = reading;
        return {
            customType: "pilot-subagent-time-budget", display: false,
            content: `pi.lot clock at ${new Date(now).toISOString()}: ${reading}`,
        };
    };
    pi.on("before_agent_start", () => {
        previousReading = undefined;
        const message = sample();
        if (message) return {message};
    });
    let pendingToolResults = 0;
    pi.on("message_end", ({message}, ctx) => {
        if (message.role === "assistant") {
            pendingToolResults = message.content.filter((part) => part.type === "toolCall").length;
            return;
        }
        // Pi emits one transcript result per top-level call, including failures.
        if (message.role !== "toolResult") return;
        pendingToolResults--;
        if (pendingToolResults !== 0 || ctx.signal?.aborted) return;
        const reading = sample();
        if (reading) pi.sendMessage(reading, {triggerTurn: false});
    });
}

function formatDuration(ms: number): string {
    return ms >= 120_000 ? `${Math.round(ms / 60_000)}min` : `${Math.ceil(ms / 1000)}s`;
}
