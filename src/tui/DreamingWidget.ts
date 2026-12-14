import type {Theme} from "@earendil-works/pi-coding-agent";
import type {Component} from "@earendil-works/pi-tui";
import type {DreamStatus} from "../memory/MemoryRuntime.js";
import {displayWidth, sanitizeTerminalLine, truncateToWidth} from "./terminalText.js";

export class DreamingWidget implements Component {
    constructor(
        private readonly read: () => DreamStatus,
        private readonly theme: Theme,
    ) {
    }

    render(width: number): string[] {
        const {phase, completed = 0, total, etaSeconds, tokens, model, failures, rejected} = this.read();
        const label = this.theme.fg("accent", this.theme.bold("Dreaming"));
        const warning = failures ? this.theme.fg("warning", ` · ${failures} failed`) : "";
        const rejections = rejected ? this.theme.fg("muted", ` · ${rejected} rejected`) : "";
        const activity = warning + rejections + this.theme.fg("muted", ` · ${compact(phase)}`);
        if (!total) return [truncateToWidth(label + activity, width)];

        const count = `${Math.min(completed + 1, total)}/${total}`;
        let line = `${label} ${count}${activity}`;
        const cells = Math.min(12, width - displayWidth(line) - 1);
        if (cells >= 4) {
            // The count identifies the current session; only finished sessions fill the bar.
            const filled = Math.min(cells, Math.floor(cells * completed / total));
            const bar = this.theme.fg("accent", "█".repeat(filled)) + this.theme.fg("dim", "░".repeat(cells - filled));
            line = `${label} ${bar} ${count}${activity}`;
        }

        const usage = tokens === undefined ? "" : `${tokens.toLocaleString()} tokens`;
        for (const detail of [formatEta(etaSeconds), usage, compact(model ?? "")]) {
            if (detail && displayWidth(`${line} · ${detail}`) <= width) {
                line += this.theme.fg("dim", ` · ${detail}`);
            }
        }
        return [truncateToWidth(line, width)];
    }

    invalidate(): void {
    }
}

function formatEta(seconds: number | undefined): string {
    if (seconds === undefined || seconds <= 0) return "";
    if (seconds < 60) return `~${Math.ceil(seconds)}s left`;
    const minutes = Math.round(seconds / 60);
    if (minutes < 60) return `~${minutes}m left`;
    const remainder = minutes % 60;
    return `~${Math.floor(minutes / 60)}h${remainder ? ` ${remainder}m` : ""} left`;
}

function compact(value: string): string {
    return sanitizeTerminalLine(value).replace(/\s+/g, " ").trim();
}
