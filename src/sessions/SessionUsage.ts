import type {SessionEntry, UsageRecord} from "@earendil-works/pi-coding-agent";

export const SUBAGENT_USAGE_KIND = "subagent";

type ModelIdentity = Pick<UsageRecord, "provider" | "model">;

/** The same billed entries Pi includes in its session stats. */
export function usageForEntry(entry: SessionEntry): UsageRecord["usage"] | undefined {
    switch (entry.type) {
        case "usage":
        case "compaction":
        case "branch_summary":
            return entry.usage;
        case "message":
            if (entry.message.role === "assistant" || entry.message.role === "toolResult") return entry.message.usage;
    }
}

/** Each child reports its own append-only entries directly to the root, never through an intermediate child. */
export class ChildSessionUsage {
    private reportedEntries = 0;

    constructor(
        private readonly getEntries: () => readonly SessionEntry[],
        private readonly getModel: () => ModelIdentity,
        private readonly note: string,
        private readonly appendUsage: (record: UsageRecord) => void,
    ) {}

    report(): void {
        const entries = this.getEntries();
        const end = entries.length;
        while (this.reportedEntries < end) {
            const entry = entries[this.reportedEntries]!;
            const usage = usageForEntry(entry);
            if (usage && (usage.totalTokens || usage.cost.total)) {
                const attribution = entry.type === "usage" ? entry
                    : entry.type === "message" && entry.message.role === "assistant" ? entry.message
                    : this.getModel();
                this.appendUsage({kind: SUBAGENT_USAGE_KIND, note: this.note,
                    provider: attribution.provider, model: attribution.model, usage});
            }
            this.reportedEntries++;
        }
    }
}
