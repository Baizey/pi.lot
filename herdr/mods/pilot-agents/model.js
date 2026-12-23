// Adapted from Herdr app 0.1.21, mods/sheet-side/agents.js.
// Changes: independent view model; exact pane observations separate from tab
// labels; core timestamps with a local fallback; folded helper escalation.

const rank = {blocked: 4, done: 3, working: 2, idle: 1};
export const statusNames = {blocked: "Needs you", done: "Done", working: "Working", idle: "Idle"};

export class AgentList {
    constructor(storage) {
        this.storage = storage;
        this.idleOpen = storage?.getItem("idle.open") === "true";
        this.folded = new Set();
        this.history = readHistory(storage);
    }

    snapshot({agents, terminals, panes, spaces, priority, rail, foldHelpers}, now) {
        this.track(agents, now);
        const listed = new Map(agents.map(agent => [agent.address, agent]));
        const paneById = new Map(panes.filter(p => p.terminal).map(p => [p.pane, p]));
        const families = new Map();
        for (const terminal of terminals) {
            if (!terminal.parent || terminal.state !== "live") continue;
            if (!families.has(terminal.parent)) families.set(terminal.parent, []);
            families.get(terminal.parent).push(terminal);
        }
        const nested = new Set();
        const entries = agents.map(agent => {
            const children = helpers(agent.address, families, listed, paneById);
            for (const child of children) nested.add(child.terminal.address);
            const history = this.history.get(agent.address);
            const forced = children.some(child => child.status === "blocked");
            // A helper's completion is its own news, not the parent's. A blocked
            // helper must still bring an idle parent up into Needs you.
            const state = children.reduce((top, child) => child.status === "done" ? top : urgent(top, child.status), agent.status);
            return {
                agent, state, children, forced, since: history.since,
                folded: !forced && (history.folded ?? foldHelpers),
                childStatus: children.reduce((top, child) => urgent(top, child.status), null),
                pane: observedPane(agent, paneById),
            };
        }).filter(row => rail || row.agent.pinned || !nested.has(row.agent.address));
        if (priority) {
            entries.sort((a, b) => rank[b.state] - rank[a.state] || b.since - a.since || b.agent.seq - a.agent.seq);
        }
        const pinned = entries.filter(row => row.agent.pinned);
        const rest = entries.filter(row => !row.agent.pinned);
        const ordered = [...pinned, ...rest];
        const groups = [];
        if (!rail) {
            labelRows(ordered, panes, spaces, priority);
            if (pinned.length) groups.push({id: "pinned", label: "Pinned", members: pinned});
            for (const row of rest) {
                const id = priority ? `status-${row.state}` : `space-${row.agent.space}`;
                if (groups.at(-1)?.id !== id) {
                    groups.push({id, label: priority ? statusNames[row.state] : row.agent.space_name,
                        state: priority ? row.state : null, members: []});
                }
                groups.at(-1).members.push(row);
            }
            for (const group of groups) {
                group.open = group.state === "idle" ? this.idleOpen : !this.folded.has(group.id);
                group.top = group.members.reduce((top, row) => urgent(top, row.state), null);
            }
        }
        return {
            ordered, groups, count: agents.length,
            needs: priority ? 0 : agents.filter(agent => agent.status === "blocked").length,
        };
    }

    toggleGroup(group) {
        if (group.state === "idle") {
            this.idleOpen = !group.open;
            this.storage?.setItem("idle.open", String(this.idleOpen));
        } else if (group.open) this.folded.add(group.id);
        else this.folded.delete(group.id);
    }

    toggleHelpers(row) {
        if (row.forced || !row.children.length) return;
        this.history.get(row.agent.address).folded = !row.folded;
        this.saveHistory();
    }

    track(agents, now) {
        let dirty = false;
        for (const agent of agents) {
            const previous = this.history.get(agent.address);
            // Looking at a completed agent changes done to idle without restarting its clock.
            const status = agent.status === "done" ? "idle" : agent.status;
            const since = agent.since ?? (previous?.status === status ? previous.since : now);
            if (previous?.status === status && previous.since === since) continue;
            this.history.set(agent.address, {status, since, folded: previous?.folded});
            dirty = true;
        }
        if (!dirty) return;
        const live = new Set(agents.map(agent => agent.address));
        for (const [address, entry] of this.history) {
            if (!live.has(address) && now - entry.since > 30 * 86400000) this.history.delete(address);
        }
        this.saveHistory();
    }

    saveHistory() {
        // Never persist pane folders, branches, titles or terminal output.
        this.storage?.setItem("agent.history", JSON.stringify([...this.history]));
    }
}

function readHistory(storage) {
    try {
        const entries = JSON.parse(storage?.getItem("agent.history") ?? "[]");
        return new Map(entries.filter(([address, value]) => typeof address === "string" &&
            Object.hasOwn(rank, value?.status) && Number.isFinite(value.since) &&
            (value.folded === undefined || typeof value.folded === "boolean")));
    } catch {
        // Corrupt local UI preferences must not prevent agent navigation.
        return new Map();
    }
}

function urgent(current, next) {
    return (rank[next] ?? 0) > (rank[current] ?? 0) ? next : current;
}

function helpers(parent, families, listed, paneById, lines = []) {
    const children = families.get(parent) ?? [];
    return children.flatMap((terminal, index) => {
        const agent = listed.get(terminal.address);
        const last = index === children.length - 1;
        const status = agent?.status ?? (terminal.status === "error" ? "blocked" : terminal.status === "done" ? "idle" : terminal.status);
        const child = {
            terminal, status, kept: Boolean(agent), pane: agent ? observedPane(agent, paneById) : null,
            lines: [...lines, last ? "└" : "├"],
        };
        return [child, ...helpers(terminal.address, families, listed, paneById, [...lines, last ? "" : "│"])];
    });
}

// Neither a tab's lead terminal nor a space's first terminal proves where
// another pane is. In particular, keep the machine prefix on every ID.
function observedPane(agent, paneById) {
    const pane = paneById.get(agent.pane);
    if (!pane || !agent.pane || pane.terminal !== agent.address || !agent.tab || pane.tab !== agent.tab) return null;
    const cwd = displayText(pane.cwd);
    const branch = displayText(pane.branch);
    if (!cwd && !branch) return null;
    // Keep roots intact. A backslash can be a literal filename character on Unix.
    const folder = /^[a-z]:[\\/]+$/i.test(cwd) ? cwd :
        cwd.split(cwd.startsWith("/") ? "/" : /[\\/]/).filter(Boolean).at(-1) ?? cwd;
    return {cwd, folder, branch};
}

function displayText(text) {
    return (text ?? "").replace(/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/g, "�");
}

function labelRows(rows, panes, spaces, priority) {
    const leads = new Map();
    for (const pane of panes) {
        if (!pane.terminal) continue;
        const lead = leads.get(pane.tab);
        if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
    }
    const tabs = new Map(spaces.flatMap(space => space.tabs).map(tab => [tab.id, tab]));
    const counts = new Map();
    for (const {agent} of rows) counts.set(agent.tab, (counts.get(agent.tab) ?? 0) + 1);
    const numbered = new Map();
    for (const row of rows) {
        const {agent} = row;
        const tab = tabs.get(agent.tab);
        const many = counts.get(agent.tab) > 1;
        const lead = many ? agent : leads.get(agent.tab);
        row.label = displayText(tab ? tabLabel(tab, lead, many) : agent.title || agent.program?.name || "");
        if (/^\d+$/.test(row.label)) numbered.set(agent.space_name, (numbered.get(agent.space_name) ?? 0) + 1);
    }
    for (const row of rows) {
        const {agent, label} = row;
        const full = priority || agent.pinned;
        const automatic = /^\d+$/.test(label) && numbered.get(agent.space_name) === 1;
        const detail = automatic ? null : label;
        row.title = full ? agent.space_name || label : detail ?? (agent.program?.name || label);
        row.detail = full ? detail : null;
        row.machine = agent.address.includes("/") ? agent.address.split("/")[0] : null;
        row.hint = [agent.space_name, detail, row.machine].filter(Boolean).join(" · ");
    }
}

function tabLabel(tab, lead, many) {
    const title = lead?.title ?? "";
    const live = title.replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();
    const path = /^[~/]|^[A-Za-z]:\\/.test(title.replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const program = lead?.program?.name;
    const telling = live && live !== (lead?.terminal ?? lead?.address) && live !== program && !path &&
        !live.includes("@") && live.toLowerCase() !== lead?.program?.key;
    return (tab.name === program || !tab.named || many) && telling ? live : tab.name;
}

export function elapsed(ms) {
    const minutes = Math.floor(ms / 60000);
    if (minutes < 1) return "<1m";
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}
