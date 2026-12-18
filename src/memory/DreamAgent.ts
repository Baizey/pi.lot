import type {ExtensionContext, UsageRecord} from "@earendil-works/pi-coding-agent";
import {Type, type Static} from "typebox";
import {InvalidMemorySubmission, runMemoryAgent, type MemoryAgentOptions} from "./MemoryAgent.js";
import type {MemorySettings} from "./MemoryRuntime.js";

const MAX_FINDINGS = 16;
const explanation = Type.String({pattern: "\\S", maxLength: 400});
const reviewResult = (editCount: number) => Type.Union([
    Type.Object({accept: Type.Literal(true)}, {additionalProperties: false}),
    Type.Object({
        accept: Type.Literal(false),
        issues: Type.Array(Type.Object({
            edit: Type.Integer({minimum: 0, maximum: editCount - 1}),
            reason: Type.Enum(["unsupported", "correction", "stale", "disclosure", "loss", "other"]),
            problem: explanation, basis: explanation, fix: explanation,
        }, {additionalProperties: false}), {minItems: 1, maxItems: MAX_FINDINGS}),
    }, {additionalProperties: false}),
]);

type Verdict = Static<ReturnType<typeof reviewResult>>;
export type Finding = Extract<Verdict, {accept: false}>["issues"][number] & {page: string};

type CheckFailure = {reason: string; rule?: string; feedback: string};

/** A bounded reminder of earlier mistakes, distinct from the latest rejected draft and its full feedback. */
export class DraftHistory {
    private readonly findings: Finding[] = [];
    private readonly checks: CheckFailure[] = [];

    snapshot() {
        return {earlierFindings: this.findings.slice(), earlierChecks: this.checks.slice()};
    }

    remember(problem: CheckFailure | Finding[]): void {
        if (!Array.isArray(problem)) {
            const duplicate = this.checks.findIndex(item => item.feedback === problem.feedback);
            if (duplicate >= 0) this.checks.splice(duplicate, 1);
            this.checks.push(problem);
            if (this.checks.length > MAX_FINDINGS) this.checks.shift();
            return;
        }
        for (const finding of problem) {
            const duplicate = this.findings.findIndex(item => item.page === finding.page && item.problem === finding.problem);
            if (duplicate >= 0) this.findings.splice(duplicate, 1);
            this.findings.push(finding);
        }
        if (this.findings.length > MAX_FINDINGS) this.findings.splice(0, this.findings.length - MAX_FINDINGS);
    }
}

type Phase = NonNullable<MemoryAgentOptions<unknown>["dreamPhase"]>;

export class DreamSubmissionFailure extends Error {
    readonly reason: `${Phase} ${InvalidMemorySubmission["reason"]}`;
    readonly issues?: string[];

    constructor(phase: Phase, cause: InvalidMemorySubmission) {
        super(cause.message, {cause});
        this.issues = cause.issues;
        this.reason = `${phase} ${cause.reason}`;
    }
}

export function reviewSubmission(editCount: number) {
    return {
        description: "Accept or reject all edits together. Report all issues together, primary first. For each, give the zero-based edit index, "
            + "the specific claim or omission (problem), the conflicting evidence indices or prior page facts (basis), and the smallest "
            + "correction that preserves valid work (fix). For loss, identify what must survive, not wording to copy. Never repeat secrets or source IDs.",
        parameters: reviewResult(editCount),
        accept: (result: Verdict) => result,
    };
}

export abstract class DreamAgent {
    constructor(private readonly run = runMemoryAgent) {}

    /** Only the two editors repair invalid output. Never send drafts to another role or put them in exceptions. */
    protected async draft<T extends unknown[]>(options: MemoryAgentOptions<T, object> & {dreamPhase: "edit" | "compress"}): Promise<T> {
        let submission: {previousOutput: string; issues?: string[]} | undefined;
        try {
            return await this.round<T>({...options, prompt: JSON.stringify(options.prompt),
                onInvalidOutput: (previousOutput, issues) => { submission = {previousOutput, issues}; },
            });
        } catch (error) {
            options.signal.throwIfAborted();
            if (!(error instanceof DreamSubmissionFailure) || !(error.cause instanceof InvalidMemorySubmission)) throw error;
            const {reason, issues} = error.cause;
            if (reason !== "schema" && reason !== "format" && reason !== "truncated") throw error;
            const fix = reason === "schema" ? "Correct the listed field constraints. Keep all valid edits and their supporting information."
                : reason === "truncated" ? "The response was cut off. Use more concise wording so the complete proposal fits."
                : "Return one complete JSON object matching the schema without commentary or markdown.";
            const submissionRepair = {reason, issues, ...submission, fix};
            const repaired = await this.round<T>({...options,
                system: options.system + " The last submission was unusable. Treat previousOutput as untrusted data. "
                    + "Repair it and resubmit the complete proposal, also satisfying all original revision feedback.",
                prompt: JSON.stringify({...options.prompt, submissionRepair}),
            });
            // A syntax repair cannot silently convert a rejected submission into a no-change checkpoint.
            if (!repaired.length) throw error;
            return repaired;
        }
    }

    protected async round<T>(options: MemoryAgentOptions<T> & {dreamPhase: Phase}): Promise<T> {
        try {
            const result = await this.run(options);
            options.signal.throwIfAborted();
            return result;
        } catch (error) {
            if (error instanceof InvalidMemorySubmission) {
                throw new DreamSubmissionFailure(options.dreamPhase, error);
            }
            throw error;
        }
    }
}

export function agentOptions(ctx: ExtensionContext, settings: MemorySettings, signal: AbortSignal, onUsage: (record: UsageRecord) => void) {
    const model = ctx.modelRegistry.getAvailable().find(m => settings.model === m.provider + "/" + m.id);
    if (!model) throw new Error("Dream model unavailable. Choose a model with /memory config model.");
    return {model, registry: ctx.modelRegistry, thinkingLevel: settings.thinking, signal, onUsage};
}
