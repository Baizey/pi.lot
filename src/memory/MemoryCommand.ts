import {isDeepStrictEqual} from "node:util";
import type {ExtensionAPI, ExtensionCommandContext} from "@earendil-works/pi-coding-agent";
import type {MemoryRuntime, MemorySettings} from "./MemoryRuntime.js";
import type {Change, Page, Snapshot} from "./MemoryStore.js";

const MEMORY = ["status", "browse", "search", "new", "landing", "on", "off"];
const PAGE = ["view", "edit", "rename", "delete"];
const DREAMING = ["status", "history", "model", "level", "budget", "run"];

export class MemoryCommand {
    private registered = false;

    constructor(private readonly pi: ExtensionAPI, private readonly runtime: MemoryRuntime) {}

    register(): void {
        if (this.registered) throw new Error("Memory commands are already registered");
        this.registered = true;
        this.pi.registerCommand("memory", {
            description: "Browse and edit the local wiki or turn memory lookup on or off",
            getArgumentCompletions: (prefix) => completions([...MEMORY, ...PAGE], prefix),
            handler: (args, ctx) => this.handle("memory", args, ctx),
        });
        this.pi.registerCommand("dreaming", {
            description: "Configure or run one manual wiki update from local session history",
            getArgumentCompletions: (prefix) => completions(DREAMING, prefix),
            handler: (args, ctx) => this.handle("dreaming", args, ctx),
        });
    }

    private async handle(command: "memory" | "dreaming", input: string, ctx: ExtensionCommandContext): Promise<void> {
        try {
            const memory = command === "memory";
            let choice = input.trim();
            if (!choice && ctx.hasUI && ctx.mode === "tui") {
                const settings = this.runtime.settings();
                const menu = memory ? `Local wiki · lookup ${settings.enabled ? "on" : "off"}`
                    : `Manual dreaming · ${plain(settings.model) || "no model"} · ${settings.thinking} · ${settings.maxTurns} turns`;
                const selected = await ctx.ui.select(menu, memory ? MEMORY : DREAMING);
                if (!selected) return;
                choice = selected;
            }
            if (!choice || choice === "status") return ctx.ui.notify(plain(this.runtime.status()), "info");
            if (!memory && choice === "history") {
                return ctx.ui.notify(plain(this.runtime.history().join("\n")) || "No dream history yet.", "info");
            }
            if (!ctx.hasUI) throw new Error(`/${command} requires an interactive dialog.`);
            const action = choice.split(/\s/, 1)[0];
            const value = choice.slice(action.length).trim();
            if (memory) await this.memory(ctx, action, value);
            else await this.dreaming(ctx, action, value);
        } catch (error) {
            ctx.ui.notify(plain(error instanceof Error ? error.message : String(error)), "error");
        }
    }

    private async memory(ctx: ExtensionCommandContext, action: string, value: string): Promise<void> {
        if (!value && (action === "on" || action === "off")) {
            const settings = this.runtime.settings();
            const enabled = action === "on";
            const message = enabled
                ? "Allow agents across projects to ask the librarian? Their model providers may receive wiki content and charge for lookups."
                : "Disable memory lookup across projects? Your local wiki will be kept.";
            return this.save(ctx, settings, {...settings, enabled}, message);
        }
        if (action === "search" && !value) {
            value = (await ctx.ui.input("Search page titles and contents"))?.trim() ?? "";
            if (!value) return;
        }
        const allowed = value ? ["new", "search", ...PAGE] : ["new", "browse", "landing", ...PAGE];
        if (!allowed.includes(action)) {
            throw new Error("Usage: /memory [status|on|off|browse|search [text]|new [title]|landing|view|edit|rename|delete [title]]");
        }

        // Don't keep a connection open during dialogs. Publish against exactly the revision the user saw.
        const snapshot = this.runtime.withStore((store) => store.snapshot());
        const change = await wikiChange(ctx, snapshot, action, value);
        if (!change) return;
        this.runtime.withStore((store) => store.publish(snapshot.revision, [change]));
        ctx.ui.notify("Local wiki updated.", "info");
    }

    private async dreaming(ctx: ExtensionCommandContext, action: string, value: string): Promise<void> {
        const settings = this.runtime.settings();
        if (!value && action === "run") {
            if (ctx.mode !== "tui") throw new Error("Run /dreaming run in an interactive terminal.");
            if (!settings.enabled) throw new Error("Enable memory with /memory on first.");
            if (!settings.model || /[\p{Cc}\p{Bidi_Control}]/u.test(settings.model)) {
                throw new Error("Choose a model with /dreaming model first.");
            }
            const message = [
                "Update the shared local wiki from one batch of history?",
                "All discoverable saved main sessions are eligible, across all projects and regardless of age.",
                `The provider for ${plain(settings.model)} may receive session text, wiki content and recent lookup purposes. Charges may apply.`,
                `Reasoning: ${settings.thinking} · Maximum turns: ${settings.maxTurns}`,
            ].join("\n");
            if (!await approve(ctx, message, "Process history once")) return;
            ctx.ui.notify("Processing one batch of local session history…", "info");
            const result = await this.runtime.dream(ctx, settings);
            ctx.ui.notify(plain(result), "info");
            return;
        }
        const next = {...settings};
        if (action === "model") {
            const models = ctx.modelRegistry.getAvailable().map(({provider, id}) => `${provider}/${id}`)
                .filter((name) => !/[\p{Cc}\p{Bidi_Control}]/u.test(name)).sort();
            if (!models.length) throw new Error("No models available. Configure a provider in Pi first.");
            const model = value || await ctx.ui.select("Dream model", models);
            if (!model) return;
            if (!models.includes(model)) throw new Error("Choose an available provider/model with /dreaming model.");
            next.model = model;
        } else if (action === "level") {
            const level = value || await ctx.ui.select("Reasoning level", ["low", "medium", "high"]);
            if (!level) return;
            if (level !== "low" && level !== "medium" && level !== "high") throw new Error("Choose low, medium or high.");
            next.thinking = level;
        } else if (action === "budget") {
            const budget = value || (await ctx.ui.input("Maximum turns per run (2–32)", String(settings.maxTurns)))?.trim();
            if (!budget) return;
            if (!/^\d+$/.test(budget) || Number(budget) < 2 || Number(budget) > 32) {
                throw new Error("The turn budget must be an integer from 2 to 32.");
            }
            next.maxTurns = Number(budget);
        } else {
            throw new Error("Usage: /dreaming [status|history|model [provider/model]|level [low|medium|high]|budget [2–32]|run]");
        }
        await this.save(ctx, settings, next,
            `Save dream settings? ${plain(next.model) || "No model"} · ${next.thinking} · ${next.maxTurns} turns`);
    }

    private async save(ctx: ExtensionCommandContext, current: MemorySettings, next: MemorySettings, message: string): Promise<void> {
        if (isDeepStrictEqual(current, next) || !await approve(ctx, message, "Save")) return;
        if (!isDeepStrictEqual(this.runtime.settings(), current)) {
            throw new Error("Memory settings changed. Review them and try again.");
        }
        this.runtime.save(next);
        ctx.ui.notify("Memory settings saved.", "info");
    }
}

async function wikiChange(ctx: ExtensionCommandContext, snapshot: Snapshot, action: string, value: string): Promise<Change | undefined> {
    if (action === "landing") {
        const content = await editText(ctx, "Wiki landing page", snapshot.landing);
        return content === undefined ? undefined : {kind: "landing", content};
    }
    if (action === "new") {
        const title = value || (await ctx.ui.input("New page title"))?.trim();
        if (!title) return;
        const content = await editText(ctx, `Page: ${plain(title)}`);
        return content === undefined ? undefined : {kind: "put", title, content};
    }

    const browse = action === "browse" || action === "search";
    const page = await choosePage(ctx, snapshot.pages, browse, value);
    if (!page) return;
    const {id, title, content} = page;
    const label = plain(title);
    if (browse) action = await ctx.ui.select(`Page: ${label}`, PAGE) ?? "";
    switch (action) {
        case "view":
            ctx.ui.notify(`${label} · revision ${page.revision}\n${plain(content)}`, "info");
            return;
        case "edit": {
            const edited = await editText(ctx, `Page: ${label}`, content);
            return edited === undefined ? undefined : {kind: "put", id, title, content: edited};
        }
        case "rename": {
            const name = (await ctx.ui.input(`Rename “${label}” to`))?.trim();
            if (!name || name === title) return;
            if (!await approve(ctx, `Rename “${label}” to “${plain(name)}” and update incoming links?`, "Save")) return;
            return {kind: "put", id, title: name, content};
        }
        case "delete":
            if (!await approve(ctx, `Delete “${label}”? This does not erase the source sessions.`, "Delete")) return;
            return {kind: "delete", id};
    }
}

async function choosePage(ctx: ExtensionCommandContext, pages: Page[], browse: boolean, value: string): Promise<Page | undefined> {
    if (!browse && value) {
        const page = pages.find((candidate) => candidate.title === value);
        if (!page) throw new Error("No page with that exact title.");
        return page;
    }
    const query = value.toLowerCase();
    const matches = pages.filter(({title, content}) => !query || title.toLowerCase().includes(query)
        || content.toLowerCase().includes(query)).sort((a, b) => a.title.localeCompare(b.title));
    if (!matches.length) {
        ctx.ui.notify(query ? "No matching pages." : "No pages yet. Use /memory new.", "info");
        return;
    }
    const titles = matches.map(({title}, i) => `${i + 1}. ${plain(title)}`);
    const selected = await ctx.ui.select("Wiki pages", titles);
    return selected ? matches[titles.indexOf(selected)] : undefined;
}

async function editText(ctx: ExtensionCommandContext, label: string, previous?: string): Promise<string | undefined> {
    const prefill = previous === undefined ? undefined : plain(previous);
    const content = await ctx.ui.editor(label, prefill);
    if (content === undefined || content === prefill) return;
    if (await approve(ctx, `${label}\nSave to the shared local wiki?`, "Save")) return content;
}

// Pi's yes/no confirmation defaults to Yes. Enter alone must never approve a save, deletion or provider request.
async function approve(ctx: ExtensionCommandContext, message: string, action: string): Promise<boolean> {
    return await ctx.ui.select(message, ["Cancel", action], {blockedKind: "permission"}) === action;
}

function completions(actions: string[], prefix: string) {
    return actions.filter((action) => action.startsWith(prefix)).map((value) => ({value, label: value}));
}

function plain(text: string): string {
    return text.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, "\uFFFD");
}
