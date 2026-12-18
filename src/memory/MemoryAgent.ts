import {runAgentLoop, type AgentTool, type ThinkingLevel} from "@earendil-works/pi-agent-core";
import {isContextOverflow, type Api, type Model} from "@earendil-works/pi-ai";
import {
    calculateContextTokens, convertToLlm, estimateTokens, type ExtensionContext, type ToolDefinition, type UsageRecord,
} from "@earendil-works/pi-coding-agent";
import type {TSchema} from "typebox";
import {Check} from "typebox/value";
import {finalSubmission} from "./finalSubmission.js";
import {LOG_ISSUE_LIMIT, schemaIssues} from "./schemaIssues.js";

export class SessionTooLarge extends Error {
    constructor() {
        super("The complete memory request does not fit the selected model's context window.");
    }
}

type DreamPhase = "read" | "edit" | "review" | "compress" | "compression review";

export class MemoryAgentTimeout extends Error {
    constructor(readonly phase: DreamPhase) {
        super(`Memory agent timed out during ${phase}`);
    }
}

export class InvalidMemorySubmission extends Error {
    constructor(readonly reason: "format" | "schema" | "turn limit" | "truncated" | "tool", message: string,
        readonly issues?: string[]) {
        super(message);
    }
}

export type MemoryAgentOptions<T, Prompt = string> = {
    model: Model<Api>;
    registry: ExtensionContext["modelRegistry"];
    thinkingLevel: ThinkingLevel;
    system: string;
    prompt: Prompt;
    onInvalidOutput?: (output: string, issues?: string[]) => void;
    tools: ToolDefinition<any, any>[];
    signal: AbortSignal;
    onUsage?: (record: UsageRecord) => void;
    submit: {description: string; parameters: TSchema; promptParameters?: TSchema; accept: (input: any) => T};
} & ({dreamPhase: DreamPhase; maxTurns?: never} | {dreamPhase?: never; maxTurns: number});

const TIMEOUT_MS = 120_000;
const MAX_DREAM_RESPONSE_MS = 10 * 60_000;
const FINAL_ONLY = "Navigation is unavailable. Submit the final JSON now, without any tool calls.";
const NAVIGATION = new Set(["memory_overview", "memory_search", "memory_fetch"]);

/** A new transcript and executable loadout per call. No session, discovery, queues or extension tool context. */
export async function runMemoryAgent<T>(opts: MemoryAgentOptions<T>): Promise<T> {
    const {model, registry, thinkingLevel, maxTurns, dreamPhase, submit} = opts;
    opts.signal.throwIfAborted();
    if (!dreamPhase && (!Number.isSafeInteger(maxTurns) || maxTurns < 1)) throw new Error("Invalid lookup turn limit");
    if (!registry.find(model.provider, model.id)) {
        throw new Error(`Memory model unavailable: ${model.provider}/${model.id}`);
    }
    const allowed = new Set<string>();
    const tools = opts.tools.map(({name, label, description, parameters, execute}) => {
        if (!NAVIGATION.has(name) || allowed.has(name)) throw new Error(`Invalid memory tool: ${name}`);
        allowed.add(name);
        // Navigation uses host-bound reads, never a worker session. Agent-core omits the fifth (session) argument.
        return {name, label, description, parameters, execute: execute as AgentTool<any>["execute"]};
    });
    let lookupTurns = 0;
    const system = [
        opts.system,
        ...(!tools.length ? [FINAL_ONLY] : []),
        ...(!dreamPhase ? [`You have at most ${maxTurns} model responses, including the final response.`] : []),
        submit.description,
        "Finish with only a JSON value matching this schema. No markdown, commentary or tool calls in the final response.",
        JSON.stringify(submit.promptParameters ?? submit.parameters),
    ].join("\n");

    const deadline = new AbortController();
    const signal = AbortSignal.any([opts.signal, deadline.signal]);
    const expire = () => deadline.abort(dreamPhase ? new MemoryAgentTimeout(dreamPhase) : new Error("Memory agent timed out"));
    // Librarian lookups share one deadline. Dream responses each get an idle timer and a fixed cap.
    let timer = dreamPhase ? undefined : setTimeout(expire, TIMEOUT_MS);
    let cap: NodeJS.Timeout | undefined;
    const resetIdle = () => {
        clearTimeout(timer);
        timer = setTimeout(expire, TIMEOUT_MS);
    };
    const clearTimers = () => {
        clearTimeout(timer);
        clearTimeout(cap);
        timer = cap = undefined;
    };
    // Let cooperative providers report their final usage on abort, but don't wait for a stalled stream.
    let abort!: () => void;
    let fallback: NodeJS.Immediate | undefined;
    const cancelled = new Promise<never>((_, reject) => {
        abort = () => { fallback = setImmediate(() => reject(signal.reason)); };
        signal.addEventListener("abort", abort, {once: true});
    });
    let onUsage = opts.onUsage;
    try {
        const run = runAgentLoop([
            {role: "system", content: system, timestamp: Date.now()},
            {role: "user", content: opts.prompt, timestamp: Date.now()},
        ], {messages: [], tools}, {
            model, convertToLlm, toolExecution: "sequential",
            reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
            cacheRetention: "none", maxRetries: 0,
        }, (event) => {
            if (event.type === "turn_start" || event.type === "tool_execution_start") signal.throwIfAborted();
            if (dreamPhase && event.type === "message_update" && !signal.aborted) {
                const update = event.assistantMessageEvent;
                if ("delta" in update && update.delta.length > 0) resetIdle();
            }
            if (event.type !== "message_end" || event.message.role !== "assistant") return;
            if (dreamPhase) clearTimers();
            const {provider, model: dispatched, usage, stopReason, content} = event.message;
            onUsage?.({kind: "memory", provider, model: dispatched, usage});
            signal.throwIfAborted();
            if (stopReason === "aborted") throw new DOMException("Memory request aborted", "AbortError");
            if (isContextOverflow(event.message, model.contextWindow)) throw new SessionTooLarge();
            if (stopReason === "length") throw new InvalidMemorySubmission("truncated", "Memory submission was truncated.");
            if (stopReason !== "stop" && stopReason !== "toolUse") {
                throw new Error(`Memory model request failed (${model.provider}/${model.id}, ${stopReason})`);
            }
            const calls = content.filter((part) => part.type === "toolCall");
            if (calls.some((call) => !allowed.has(call.name))) throw new InvalidMemorySubmission("tool", "Memory tool not allowed");
            if (calls.length > 8) throw new InvalidMemorySubmission("tool", "Too many memory tool calls in one response");
            if (!dreamPhase && ++lookupTurns >= maxTurns && calls.length) {
                throw new InvalidMemorySubmission("turn limit", "Memory lookup turn limit reached");
            }
        }, signal, (selected, context, options) => {
            signal.throwIfAborted();
            // Check the actual transcript, including tool schemas, fetched pages and prior usage, on every turn.
            // Pi estimates text at four characters/token; allow headroom for JSON and provider framing.
            let input = 0;
            for (const message of context.messages) {
                input += Math.ceil(estimateTokens(message) * 1.25) + 12;
                if (message.role === "assistant") input = Math.max(input, calculateContextTokens(message.usage));
            }
            const limit = Math.min(selected.maxTokens || 8192, 8192);
            const maxTokens = Math.min(limit, selected.contextWindow - input);
            if (maxTokens < Math.min(limit, 1024)) throw new SessionTooLarge();
            if (dreamPhase) {
                resetIdle();
                cap = setTimeout(expire, MAX_DREAM_RESPONSE_MS);
            }
            return registry.streamSimple(selected, context, {...options, maxTokens});
        });
        const messages = await Promise.race([run, cancelled]).catch(error => {
            // Some providers reject the stream with their own AbortError before our fallback.
            signal.throwIfAborted();
            throw error;
        });
        signal.throwIfAborted();
        const last = messages.at(-1);
        if (last?.role !== "assistant" || last.stopReason !== "stop") throw new InvalidMemorySubmission("format", "Missing memory submission");
        let input: unknown;
        let output: string | undefined;
        try {
            output = finalSubmission(last.content);
            input = JSON.parse(output);
        } catch {
            if (output !== undefined) opts.onInvalidOutput?.(output);
            // Parser diagnostics may include private model output.
            throw new InvalidMemorySubmission("format", "Invalid memory submission: expected JSON");
        }
        if (!Check(submit.parameters, input)) {
            const issues = dreamPhase ? schemaIssues(submit.parameters, input, opts.onInvalidOutput ? Infinity : LOG_ISSUE_LIMIT) : undefined;
            opts.onInvalidOutput?.(output, issues);
            throw new InvalidMemorySubmission("schema", "Invalid memory submission: schema mismatch", issues?.slice(0, LOG_ISSUE_LIMIT));
        }
        return submit.accept(input);
    } finally {
        onUsage = undefined;
        clearTimers();
        if (fallback) clearImmediate(fallback);
        signal.removeEventListener("abort", abort);
    }
}
