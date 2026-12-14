import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";
import {ToolDisplayRows} from "../tui/tool/ToolDisplayRows.js";
import {ToolArgumentPlacement} from "../tui/tool/ToolPresentation.js";
import {memoryTool} from "./Librarian.js";
import {MemoryCommand} from "./MemoryCommand.js";
import {MemoryRuntime} from "./MemoryRuntime.js";

/** Only this read-only facade joins the normal worker tool catalogs. */
export class MemoryExtension {
    private readonly runtime: MemoryRuntime;
    private readonly lookup: ReturnType<typeof memoryTool>;
    private registered = false;
    private enabled = false;

    constructor(private readonly pi: ExtensionAPI, directory?: string, displayRows = new ToolDisplayRows()) {
        this.runtime = new MemoryRuntime(directory, () => this.refresh(), (usage) => pi.appendUsage(usage));
        const lookup = memoryTool(() => {
            // Retained children and other running pi.lot instances may have an older loadout.
            if (!this.runtime.enabled()) throw new Error("Memory is disabled.");
            return this.runtime.open();
        }, (usage) => pi.appendUsage(usage));
        this.lookup = {...lookup, ...displayRows.bind<{purpose: string}>({
            toolName: lookup.name,
            arguments: [{key: "purpose", placement: ToolArgumentPlacement.TITLE_PRIMARY}],
            result: {wrap: true},
        })};
    }

    register(): void {
        new MemoryCommand(this.pi, this.runtime).register();
        this.refresh();
    }

    childTools() {
        return this.runtime.enabled() ? [this.lookup] : [];
    }

    refresh(): void {
        const enabled = this.runtime.enabled();
        if (enabled === this.enabled) return;
        if (!this.registered) {
            this.pi.registerTool(this.lookup);
            this.registered = true;
        } else {
            const tools = new Set(this.pi.getActiveTools());
            if (enabled) tools.add(this.lookup.name);
            else tools.delete(this.lookup.name);
            this.pi.setActiveTools([...tools]);
        }
        this.enabled = enabled;
    }

    shutdown(): void {
        this.runtime.cancel();
    }
}
