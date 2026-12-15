import fs from "node:fs";
import path from "node:path";
import type {DraftEvent} from "./DreamEditor.js";
import type {DreamDeferral} from "./DreamReaders.js";

export type SessionOutcome = DreamDeferral | "committed" | "unchanged" | "stopped" | "cancelled";

/** Log decisions as they happen, but only report success after atomic publication. */
export class DreamSessionLog {
    private revisions = 0;
    private rejected = false;

    constructor(
        private readonly directory: string,
        private readonly started: number,
        private readonly model: string,
        private readonly position: number,
        private readonly remaining: () => number,
    ) {}

    draft(event: DraftEvent): void {
        if (event.event === "revision") {
            this.revisions++;
            this.append("dream-rejections.log", {event: "revision"});
        } else {
            this.rejected = true;
            this.append("dream-rejections.log", {
                event: "rejected", reason: event.reason, rule: event.rule, decision: event.decision,
            });
        }
    }

    finish(outcome: SessionOutcome): void {
        if (typeof outcome === "object" && outcome.kind === "failed") {
            this.append("dream-errors.log", {
                reason: outcome.reason, issues: outcome.failure === "submission" ? outcome.issues : undefined,
            });
        }
        // Reader-stage and final publication rejections have no editor event.
        const status = typeof outcome === "string" ? outcome : outcome.kind;
        if (!this.rejected && status !== "rejected") return;
        this.append("dream-rejections.log", status === "committed" ? {event: "committed"} : {
            event: "pending", status,
            reason: typeof outcome === "object" && "reason" in outcome ? outcome.reason : undefined,
        });
    }

    private append(filename: "dream-errors.log" | "dream-rejections.log", detail: object): void {
        const directory = path.join(path.dirname(this.directory), "logs");
        const record = {
            time: new Date().toISOString(), runStarted: new Date(this.started).toISOString(),
            model: this.model, position: this.position, remainingTurns: this.remaining(), revisions: this.revisions,
            ...detail,
        };
        try {
            fs.mkdirSync(directory, {recursive: true, mode: 0o700});
            const dir = fs.openSync(directory, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
            try {
                const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND
                    | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
                const file = fs.openSync(`/proc/self/fd/${dir}/${filename}`, flags, 0o600);
                try {
                    const stat = fs.fstatSync(file);
                    if (!stat.isFile() || stat.nlink !== 1) return;
                    if (stat.mode & 0o077) fs.fchmodSync(file, 0o600);
                    fs.writeSync(file, JSON.stringify(record) + "\n");
                } finally { fs.closeSync(file); }
            } finally { fs.closeSync(dir); }
        } catch {
            // A missing log must not interrupt the writer or change whether a session is retried.
        }
    }
}
