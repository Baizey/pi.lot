import type {ExtensionAPI, ExtensionContext} from "@earendil-works/pi-coding-agent";
import {MAX_POLICY_REASON_LENGTH} from "../policy/PolicyGuidance.js";
import {type PolicySlips, validateSlipName} from "../policy/PolicySlips.js";
import type {PolicyRuntime} from "../policy/PolicyRuntime.js";
import {confirmWithDetails} from "../tui/UiDecisionFlowManager.js";
import {decisionDisplayText} from "../tui/UiDecisionPrompt.js";
import {chooseFromCatalog} from "../tui/SettingsChoice.js";

enum PolicyAction {
    ACTIVE_GUIDANCE = "Active guidance",
    CREATE = "Create slip",
    EDIT = "View / edit slip",
    RENAME = "Rename slip",
    DELETE = "Delete slip",
}

const ACTIONS = Object.values(PolicyAction);

export class PolicyCommand {
    private registered = false;

    constructor(
        private readonly pi: ExtensionAPI,
        private readonly slips: PolicySlips,
        private readonly runtime: () => PolicyRuntime,
    ) {}

    register(): void {
        if (this.registered) throw new Error("Policy command is already registered");
        this.registered = true;
        this.pi.registerCommand("policy", {
            description: "Manage local policy slips and active guidance",
            handler: async (args, ctx) => {
                if (!ctx.hasUI) return;
                if (args.trim()) return ctx.ui.notify("Usage: /policy", "error");
                try {
                    const selected = await chooseFromCatalog(ctx, "Policy", ACTIONS);
                    const action = ACTIONS.find(item => item === selected);
                    if (action === PolicyAction.ACTIVE_GUIDANCE) return await this.manageGuidance(ctx);
                    if (action) await this.manageSlip(ctx, action);
                } catch (error) {
                    const message = error instanceof Error ? error.message : "Unable to manage policy slips.";
                    ctx.ui.notify(message.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " "), "error");
                }
            },
        });
    }

    private async manageGuidance(ctx: ExtensionContext): Promise<void> {
        const runtime = this.runtime();
        const entries = runtime.activeGuidance();
        if (!entries.length) return ctx.ui.notify("No active guidance in this session.", "info");
        const selected = await chooseFromCatalog(ctx, PolicyAction.ACTIVE_GUIDANCE, entries.map((entry, index) => ({
            value: String(index),
            label: decisionDisplayText(`${index + 1}. ${entry.status} ${entry.accessType} · ${entry.slip ?? entry.scope}`),
            description: decisionDisplayText(`${entry.agentIdentifier} · ${entry.reason}`),
        })));
        if (selected === undefined) return;
        const entry = entries[Number(selected)];
        if (!entry) return;
        if (await confirmWithDetails(ctx, "Revoke this guidance? Existing decisions are unchanged.", "Revoke", [
            {label: "Branch", value: entry.agentIdentifier},
            {label: `${entry.status} ${entry.accessType}`, value: entry.target},
            {label: "Scope", value: entry.scope},
            {label: "Reason", value: entry.reason, multiline: true},
        ])) {
            runtime.revokeGuidance(entry);
            ctx.ui.notify("Revoked session guidance.", "info");
        }
    }

    private async manageSlip(ctx: ExtensionContext, action: PolicyAction): Promise<void> {
        const {ui} = ctx;
        const slips = this.slips.list();
        const editorTitle = `Rationale (plain text, up to ${MAX_POLICY_REASON_LENGTH} characters)`;
        if (action === PolicyAction.CREATE) {
            const name = await ui.input("New slip name (1–48 printable ASCII characters)", "e.g. Local test data");
            if (name === undefined) return;
            validateSlipName(name, slips);
            const text = await ui.editor(`${name} · ${editorTitle}`);
            if (text === undefined) return;
            this.slips.save(slips, [...slips, {name, text}]);
        } else {
            if (!slips.length) return ui.notify("No saved slips. Choose Create slip in /policy.", "info");
            const selected = await chooseFromCatalog(ctx, action, slips.map(({name, text}) => ({
                value: name, label: name, description: text.replace(/\s+/g, " "),
            })));
            const slip = slips.find(({name}) => name === selected);
            if (!slip) return;
            if (action === PolicyAction.DELETE) {
                if (!await ui.confirm("Delete policy slip?", `Remove “${slip.name}” from the local library?`)) return;
                this.slips.save(slips, slips.filter(item => item !== slip));
                return ui.notify("Deleted local policy slip.", "info");
            }
            const next = {...slip};
            if (action === PolicyAction.RENAME) {
                const name = await ui.input(`New name for “${slip.name}”`);
                if (name === undefined || name === slip.name) return;
                next.name = name;
            } else {
                const text = await ui.editor(`${slip.name} · ${editorTitle}`, slip.text);
                if (text === undefined || text === slip.text) return;
                next.text = text;
            }
            this.slips.save(slips, slips.map(item => item === slip ? next : item));
        }
        ui.notify("Saved local policy slip.", "info");
    }
}
