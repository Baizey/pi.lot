import type {AgentToolResult} from "@earendil-works/pi-coding-agent";
import {subagentJobTree} from "./SubagentJobTree.js";
import {
    SubagentJobStatus,
    type SubagentJobSnapshot,
} from "./types";

const MAX_TOOL_OUTPUT_CHARS = 100_000;
// Allow for a continuation instruction, its job ID and the omission count.
const PAGE_FOOTER_RESERVE = 256;

export type SubagentToolDetails = {jobs: SubagentJobSnapshot[]; nextAfterJobId?: string};
export type SubagentToolResultOptions = {tree?: boolean; afterJobId?: string};

export function subagentToolResult(
    jobs: SubagentJobSnapshot[],
    {tree = false, afterJobId}: SubagentToolResultOptions = {},
): AgentToolResult<SubagentToolDetails> {
    const ordered = tree ? subagentJobTree(jobs) : jobs.map((job) => ({job, prefix: ""}));
    let start = 0;
    if (afterJobId !== undefined) {
        const previous = ordered.findIndex(({job}) => job.id === afterJobId);
        if (previous < 0) throw new Error("afterJobId is absent from the current selection. Omit it to restart the listing.");
        start = previous + 1;
    }
    const lines: string[] = tree ? ["Subagent tree:"] : [];
    const page: SubagentToolDetails = {jobs: []};
    const separator = tree ? "\n" : "\n\n";
    let length = lines[0]?.length ?? 0;
    for (let index = start; index < ordered.length; index++) {
        const {job, prefix} = ordered[index]!;
        const text = tree ? treeRow(job, prefix) : jobDetails(job);
        length += text.length + (lines.length > 0 ? separator.length : 0);
        if (length > MAX_TOOL_OUTPUT_CHARS - PAGE_FOOTER_RESERVE && page.jobs.length > 0) {
            page.nextAfterJobId = page.jobs.at(-1)!.id;
            lines.push(`[Jobs remaining: ${ordered.length - index}. Continue subagent_status with the same jobIds and afterJobId="${page.nextAfterJobId}".]`);
            break;
        }
        page.jobs.push(job);
        lines.push(text);
    }
    const empty = afterJobId === undefined ? "No subagent jobs." : "No more subagent jobs.";
    const text = page.jobs.length ? lines.join(separator) : empty;
    return {content: [{type: "text", text}], details: page};
}

function jobDetails(job: SubagentJobSnapshot): string {
    const lines = [
        `## ${job.role} (${job.id})`,
        `Status: ${job.status}`,
        `Reasoning: ${job.reasoningSkill} skill, ${job.reasoningAmount} amount`,
        `Capabilities: ${job.capabilities.length > 0 ? job.capabilities.join(", ") : "(none)"}`,
        `Task: ${preview(job.task, 2_000)}`,
    ];
    if (job.resolvedModel) {
        const thinking = job.resolvedThinkingLevel ? `; thinking ${job.resolvedThinkingLevel}` : "";
        const source = job.modelSelectionSource ? `; selected by ${job.modelSelectionSource}` : "";
        lines.push(`Resolved model: ${preview(job.resolvedModel + thinking + source, 1_000)}`);
    }
    if (job.latestLine && (job.status === SubagentJobStatus.QUEUED || job.status === SubagentJobStatus.RUNNING)) {
        lines.push(`Latest: ${preview(job.latestLine, 300)}`);
    }
    // The coordinator already bounds output to 50k. Keep the entire retained answer on one page.
    if (job.output) lines.push("", job.output);
    if (job.error) lines.push("", `Error: ${preview(job.error, 40_000)}`);
    if (job.status === SubagentJobStatus.RUNNING) {
        lines.push("", "Use subagent_message to steer this active job.");
    }
    if (job.status === SubagentJobStatus.IDLE) {
        lines.push("", "This conversation is idle and can receive a follow-up turn through subagent_message.");
    }
    return lines.join("\n");
}

function treeRow(job: SubagentJobSnapshot, prefix: string): string {
    const latest = job.latestLine ? ` · ${oneLine(preview(job.latestLine, 300))}` : "";
    return `${prefix}${statusMarker(job.status)} ${oneLine(job.role)} (${job.id}) — ${job.status}: ${oneLine(preview(job.task, 240))}${latest}`;
}

function statusMarker(status: SubagentJobStatus): string {
    switch (status) {
        case SubagentJobStatus.RUNNING:
            return "●";
        case SubagentJobStatus.QUEUED:
            return "◌";
        case SubagentJobStatus.IDLE:
            return "○";
        case SubagentJobStatus.FAILED:
        case SubagentJobStatus.TIMED_OUT:
            return "!";
        case SubagentJobStatus.CANCELLED:
            return "×";
    }
}

function oneLine(value: string): string {
    return value.replace(/\s+/g, " ").trim();
}

function preview(value: string, limit: number): string {
    return value.length <= limit ? value : value.slice(0, limit) + "…[truncated]";
}
