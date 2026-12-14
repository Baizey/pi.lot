import {isDeepStrictEqual} from "node:util";
import type {ExtensionAPI, ExtensionCommandContext} from "@earendil-works/pi-coding-agent";
import type {DreamStatus, MemoryRuntime, MemorySettings} from "../memory/MemoryRuntime.js";
import {AUTO_SUBAGENT_MODEL} from "../subagents/SubagentDefaults.js";
import {SubagentReasoningSkill} from "../subagents/SubagentReasoning.js";
import type {SubagentRuntime} from "../subagents/SubagentRuntime.js";
import {DreamingWidget} from "../tui/DreamingWidget.js";
import {chooseFromCatalog} from "../tui/SettingsChoice.js";

const WIDGET = "pi.lot-dreaming";
const ACTIONS = ["status", "history", "model", "level", "budget", "run", "cancel"];
const LEVELS: MemorySettings["thinking"][] = ["low", "medium", "high"];
const BUDGETS = Array.from({length: 31}, (_, index) => String(index + 2));
const USAGE = "Usage: /dreaming [status|history|model [auto|provider/model]|level [low|medium|high]|budget [2–32]|run|cancel]";

export class DreamingCommand {
    private registered = false;
    private active?: {cancel: () => void; done: Promise<void>; closing: boolean};

    constructor(
        private readonly pi: ExtensionAPI,
        private readonly runtime: MemoryRuntime,
        private readonly subagents: SubagentRuntime,
    ) {}

    register(): void {
        if (this.registered) throw new Error("Dreaming command is already registered");
        this.registered = true;
        this.pi.registerCommand("dreaming", {
            description: "Configure dreaming or update memory from all pending main sessions",
            getArgumentCompletions: (prefix) => this.completions(prefix),
            handler: async (args, ctx) => {
                try {
                    await this.handle(ctx, args.trim());
                } catch (error) {
                    ctx.ui.notify(plain(error instanceof Error ? error.message : String(error)), "error");
                }
            },
        });
    }

    async stopSession(): Promise<void> {
        if (!this.active) return;
        this.active.closing = true;
        this.active.cancel();
        await this.active.done;
    }

    private async handle(ctx: ExtensionCommandContext, input: string): Promise<void> {
        const settings = this.runtime.settings();
        const terminal = ctx.hasUI && ctx.mode === "tui";
        const choice = input || (terminal ? await this.menu(ctx, settings) : "status");
        if (!choice) return;
        if (choice === "status") {
            const {memory, last} = this.runtime.overview();
            ctx.ui.notify(plain(`${memory}\n${describe(settings)}\n${last}`), "info");
        } else if (choice === "history") {
            ctx.ui.notify(plain(this.runtime.history().join("\n")) || "No dreams yet.", "info");
        } else if (choice === "run") {
            if (!terminal) throw new Error("Run /dreaming run in an interactive terminal.");
            this.start(ctx, settings);
        } else if (choice === "cancel") {
            if (this.active) this.active.cancel();
            else ctx.ui.notify("No dream is running.", "info");
        } else {
            if (!ctx.hasUI) throw new Error("Changing dream settings requires an interactive dialog.");
            const [action] = choice.split(/\s/, 1);
            await this.configure(ctx, settings, action, choice.slice(action.length).trim());
        }
    }

    private menu(ctx: ExtensionCommandContext, settings: MemorySettings) {
        const {memory, last} = this.runtime.overview();
        return chooseFromCatalog(ctx, `Dreaming · ${plain(memory)}`, [
            {value: "model", label: "Model", description: plain(settings.model)},
            {value: "level", label: "Reasoning level", description: settings.thinking},
            {value: "budget", label: "Budget", description: `${settings.maxTurns} turns per session`},
            this.active ? {value: "cancel", label: "Cancel", description: "Keep completed sessions"}
                : {value: "run", label: "Run", description: "Process all pending main sessions across projects"},
            {value: "history", label: "History", description: "Recent dream summaries"},
            {value: "status", label: "Status", description: plain(last)},
        ]);
    }

    private async configure(ctx: ExtensionCommandContext, settings: MemorySettings, action: string, value: string) {
        const next = {...settings};
        if (action === "model") {
            const model = value || await chooseFromCatalog(ctx, "Dream model", [
                {value: AUTO_SUBAGENT_MODEL, label: AUTO_SUBAGENT_MODEL, description: "Best available model"},
                ...this.models(),
            ], settings.model);
            if (!model) return;
            if (model !== AUTO_SUBAGENT_MODEL) this.requireAvailable(model);
            next.model = model;
        } else if (action === "level") {
            const level = value || await chooseFromCatalog(ctx, "Reasoning level", LEVELS, settings.thinking);
            if (!level) return;
            const thinking = LEVELS.find((option) => option === level);
            if (!thinking) throw new Error("Choose low, medium or high.");
            next.thinking = thinking;
        } else if (action === "budget") {
            const budget = value || await chooseFromCatalog(ctx, "Maximum turns per session", BUDGETS, String(settings.maxTurns));
            if (!budget) return;
            if (!BUDGETS.includes(budget)) throw new Error("Choose 2–32 turns per session.");
            next.maxTurns = Number(budget);
        } else {
            throw new Error(USAGE);
        }
        if (isDeepStrictEqual(settings, next)) return;
        if (!isDeepStrictEqual(this.runtime.settings(), settings)) {
            throw new Error("Dream settings changed. Review them and try again.");
        }
        this.runtime.save(next);
        this.active?.cancel();
        ctx.ui.notify(plain(`Saved · ${describe(next)}`), "info");
    }

    private start(ctx: ExtensionCommandContext, settings: MemorySettings): void {
        if (this.active) throw new Error("A dream is already running.");
        const controller = new AbortController();
        let status: DreamStatus = {phase: "Resolving model…"};
        let requestRender: (() => void) | undefined;
        ctx.ui.setWidget(WIDGET, (tui, theme) => {
            requestRender = () => tui.requestRender();
            return new DreamingWidget(() => status, theme);
        });
        const update = (next: DreamStatus) => {
            if (controller.signal.aborted) return;
            status = next;
            requestRender?.();
        };
        const cancel = () => {
            update({...status, phase: "Cancelling…", etaSeconds: undefined});
            controller.abort();
        };
        // Return control to the editor even while resolving the model. The session owns cleanup.
        const done = this.process(ctx, settings, controller.signal, update).then(
            result => { if (!this.active?.closing) ctx.ui.notify(plain(result), "info"); },
            error => { if (!this.active?.closing) ctx.ui.notify(plain(error instanceof Error ? error.message : String(error)), "error"); },
        ).finally(() => {
            this.active = undefined;
            ctx.ui.setWidget(WIDGET, undefined);
        });
        this.active = {cancel, done, closing: false};
    }

    private async process(ctx: ExtensionCommandContext, settings: MemorySettings, signal: AbortSignal,
        update: (status: DreamStatus) => void): Promise<string> {
        let model: string;
        try {
            model = settings.model === AUTO_SUBAGENT_MODEL
                ? await this.subagents.resolveAutomaticModel(SubagentReasoningSkill.MAX, signal)
                : this.requireAvailable(settings.model);
            signal.throwIfAborted();
        } catch (error) {
            if (signal.aborted) return "Cancelled before processing sessions.";
            throw error;
        }
        const report = (status: DreamStatus) => update({...status, model});
        report({phase: "Starting…"});
        return this.runtime.dream(ctx, {settings, model, signal, report});
    }

    private requireAvailable(model: string): string {
        if (!this.models().includes(model)) throw new Error("Choose an available model with /dreaming model.");
        return model;
    }

    private models(): string[] {
        return this.subagents.availableModels().filter((model) => !/[\p{Cc}\p{Bidi_Control}]/u.test(model));
    }

    private completions(prefix: string) {
        const [action] = prefix.split(/\s/, 1);
        const values = action === prefix ? ACTIONS : action === "model" ? [AUTO_SUBAGENT_MODEL, ...this.models()]
            : action === "level" ? LEVELS : action === "budget" ? BUDGETS : [];
        const start = action === prefix ? "" : `${action} `;
        return values.filter((label) => (start + label).startsWith(prefix)).map((label) => ({label, value: start + label}));
    }
}

function describe(settings: MemorySettings): string {
    return `${settings.model} · ${settings.thinking} reasoning · ${settings.maxTurns} turns per session`;
}

function plain(text: string): string {
    return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, "\uFFFD");
}
