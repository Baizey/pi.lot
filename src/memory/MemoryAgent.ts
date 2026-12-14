import {runAgentLoop, type AgentTool, type ThinkingLevel} from "@earendil-works/pi-agent-core";
import {contentText, type Api, type Model} from "@earendil-works/pi-ai";
import {convertToLlm, type ExtensionContext, type ToolDefinition, type UsageRecord} from "@earendil-works/pi-coding-agent";
import type {TSchema} from "typebox";
import {Check} from "typebox/value";

type MemoryAgentOptions<T> = {
    model: Model<Api>;
    registry: ExtensionContext["modelRegistry"];
    thinkingLevel: ThinkingLevel;
    system: string;
    prompt: string;
    tools: ToolDefinition<any, any>[];
    signal: AbortSignal;
    maxTurns: number;
    onUsage?: (record: UsageRecord) => void;
    submit: {description: string; parameters: TSchema; accept: (input: any) => T};
};

const NAVIGATION = new Set(["memory_overview", "memory_search", "memory_fetch"]);

/** A new transcript and executable loadout per call. No session, discovery, queues or extension tool context. */
export async function runMemoryAgent<T>(opts: MemoryAgentOptions<T>): Promise<T> {
    const {model, registry, thinkingLevel, maxTurns, submit} = opts;
    opts.signal.throwIfAborted();
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) throw new Error("Invalid memory agent turn limit");
    if (!registry.find(model.provider, model.id)) {
        throw new Error(`Memory model unavailable: ${model.provider}/${model.id}`);
    }
    const allowed = new Set<string>();
    const tools = opts.tools.map(({name, label, description, parameters, execute}) => {
        if (!NAVIGATION.has(name) || allowed.has(name)) throw new Error(`Invalid memory tool: ${name}`);
        allowed.add(name);
        // These definitions close over a snapshot only. Agent-core calls them without a fifth (session) argument.
        return {name, label, description, parameters, execute: execute as AgentTool<any>["execute"]};
    });
    const system = [
        opts.system,
        `You have at most ${maxTurns} model responses, including the final response.`,
        submit.description,
        "Finish with only a JSON value matching this schema. No markdown, commentary or tool calls in the final response.",
        JSON.stringify(submit.parameters),
    ].join("\n");

    const deadline = new AbortController();
    const signal = AbortSignal.any([opts.signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(new Error("Memory agent timed out")), 120_000);
    // Let cooperative providers report their final usage on abort, but don't wait for a stalled stream.
    let abort!: () => void;
    let fallback: NodeJS.Immediate | undefined;
    const cancelled = new Promise<never>((_, reject) => {
        abort = () => { fallback = setImmediate(() => reject(signal.reason)); };
        signal.addEventListener("abort", abort, {once: true});
    });
    let onUsage = opts.onUsage;
    let turns = 0;
    try {
        const run = runAgentLoop([
            {role: "system", content: system, timestamp: Date.now()},
            {role: "user", content: opts.prompt, timestamp: Date.now()},
        ], {messages: [], tools}, {
            model, convertToLlm, toolExecution: "sequential",
            reasoning: thinkingLevel === "off" ? undefined : thinkingLevel,
            cacheRetention: "none", maxRetries: 0, maxTokens: Math.min(model.maxTokens || 8192, 8192),
        }, (event) => {
            if (event.type === "turn_start" || event.type === "tool_execution_start") signal.throwIfAborted();
            if (event.type !== "message_end" || event.message.role !== "assistant") return;
            const {provider, model: dispatched, usage, stopReason, content} = event.message;
            onUsage?.({kind: "memory", provider, model: dispatched, usage});
            signal.throwIfAborted();
            if (stopReason === "aborted") throw new DOMException("Memory request aborted", "AbortError");
            if (stopReason !== "stop" && stopReason !== "toolUse") {
                throw new Error(`Memory model request failed (${model.provider}/${model.id}, ${stopReason})`);
            }
            const calls = content.filter((part) => part.type === "toolCall");
            if (calls.some((call) => !allowed.has(call.name))) throw new Error("Memory tool not allowed");
            if (calls.length > 8) throw new Error("Too many memory tool calls in one response");
            if (++turns >= maxTurns && calls.length) throw new Error("Memory agent turn limit reached");
        }, signal, registry.streamSimple.bind(registry));
        const messages = await Promise.race([run, cancelled]);
        signal.throwIfAborted();
        const last = messages.at(-1);
        if (last?.role !== "assistant" || last.stopReason !== "stop") throw new Error("Missing memory submission");
        let input: unknown;
        try {
            input = JSON.parse(contentText(last.content));
        } catch {
            // Parser diagnostics may include private model output.
            throw new Error("Invalid memory submission: expected JSON");
        }
        if (!Check(submit.parameters, input)) throw new Error("Invalid memory submission: schema mismatch");
        return submit.accept(input);
    } finally {
        onUsage = undefined;
        clearTimeout(timer);
        if (fallback) clearImmediate(fallback);
        signal.removeEventListener("abort", abort);
    }
}
