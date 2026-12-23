// Adapted from Herdr app 0.1.21, mods/sheet-side/{main,agents,sidebar}.js.
// Changes: Agents block only, flat rows with stable action slots, exact pane
// context and native terminal.pin. The sort popup and chrome icons stay shipped.

import {View, div, image, svg} from "gpui-kit";
import {h_flex, v_flex} from "gpui-base";
import {
    agents, checking, focused, layout, layoutOptions, openOverlay, panes, run,
    setAgentOrder, shared, spaces, terminals, theme, window,
} from "herdr";
import {AgentList, elapsed, statusNames} from "./model.js";

export default class PilotAgents extends View {
    init(_props, cx) {
        this.list = new AgentList(checking() ? null : localStorage);
        if (!checking()) {
            cx.timer.every(30000, cx => {
                if (this.hasAges && window()?.visible) cx.notify();
            });
        }
    }

    render() {
        const t = theme();
        const root = layout();
        const width = sidebar(root)?.size?.px ?? 268;
        const rail = width < 160;
        const priority = shared("agents.sort") !== "grouped";
        const now = Date.now();
        const model = this.list.snapshot({
            agents: agents(), terminals: terminals(), panes: rail ? [] : panes(), spaces: rail ? [] : spaces(),
            priority, rail, foldHelpers: layoutOptions().helpers === "folded",
        }, now);
        this.hasAges = !rail && model.count > 0;
        if (!checking()) setAgentOrder(model.ordered.map(row => row.agent.address));
        const rows = rail ? model.ordered.map((row, i) => this.railRow(t, row, i)) :
            this.expandedRows(t, model.groups, priority, width, now);
        return v_flex().size_full().min_h(0).text_size(13)
            .when(!rail, el => el.child(this.heading(t, model, priority)))
            .when(!rail && !model.count, el => el.child(div().px(16).text_size(12).line_height("18px").text_color(t.muted)
                .tooltip("Older versions and agents inside tmux may not report it.")
                .child("Agents show up here once they report their status.")))
            .child(v_flex().id("agent-list").flex_1().min_h(0).px(rail ? 0 : 8)
                .overflow_y_scrollbar().mode("hover").children(rows))
            .when(rail, el => el.child(h_flex().id("expand-sidebar").h(28).flex_none().items_center().justify_center()
                .text_color(t.muted).hover(s => s.text_color(t.foreground)).cursor_pointer()
                .tooltip("Expand sidebar").accessibility_label("Expand sidebar")
                .on_click(() => expandSidebar(root)).child("»")));
    }

    expandedRows(t, groups, priority, width, now) {
        const shown = focused()?.agent;
        const rows = [];
        for (const group of groups) {
            rows.push(this.section(t, group, priority));
            if (!group.open) continue;
            for (const row of group.members) {
                rows.push(this.agentRow(t, row, width, now));
                if (row.folded) continue;
                for (const child of row.children) rows.push(this.helperRow(t, row.agent.address, child, shown, width));
            }
        }
        return rows;
    }

    heading(t, model, priority) {
        const label = `Sort agents: ${priority ? "Priority" : "Grouped by space"}`;
        return h_flex().h(30).mt(6).px(16).gap(6).flex_none().items_center().text_size(11.5).font_medium()
            .text_color(t.foreground).child("Agents")
            .when(model.count > 0, el => el.child(div().text_color(t.muted).child(String(model.count))))
            .child(div().flex_1().min_w(0).truncate().text_color(t.blocked)
                .child(model.needs ? `${model.needs} ${model.needs === 1 ? "needs" : "need"} you` : ""))
            .child(h_flex().id("agent-sort").size(26).flex_none().items_center().justify_center()
                .text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
                .tooltip(label).accessibility_label(label)
                .on_click(() => openOverlay({mod: "agents", kind: "popup", width: 200, height: 140, props: {sortMenu: true}}))
                .child(icon(priority ? "clock" : "layers", 15)));
    }

    section(t, group, priority) {
        const idle = group.state === "idle";
        return h_flex().id(`section-${group.id}`).mt(4).h(26).px(8).gap(7).flex_none().items_center()
            .text_size(11.5).text_color(!idle && group.state ? t[group.state] : t.muted)
            .hover(s => s.bg(t.hover)).cursor_pointer()
            .on_click((_e, cx) => {
                this.list.toggleGroup(group);
                cx.notify();
            })
            .child(div().min_w(0).truncate().font_medium().child(group.label))
            .when(priority || !group.open, el => el.child(div().flex_none().text_color(t.muted).child(String(group.members.length))))
            .child(div().flex_1())
            .when(!group.open && !group.state && group.top !== "idle", el => el.child(mark(t, group.top)))
            .when(!group.open || idle, el => el.child(icon(group.open ? "chevron-down" : "chevron-right", 13).text_color(t.muted)));
    }

    agentRow(t, row, width, now) {
        const a = row.agent;
        const compact = width < 220;
        const hovered = this.hovered === a.address;
        const fold = (_event, cx) => {
            cx.stop_propagation();
            this.list.toggleHelpers(row);
            cx.notify();
        };
        const hint = tooltip(row.hint, a.status, row.pane);
        const secondary = a.focused ? t.foreground : t.muted;
        const age = div().flex_1().min_w(0).truncate().text_right().text_size(11.5).text_color(secondary).child(elapsed(now - row.since));
        const line = h_flex().h(row.pane ? 26 : 30).flex_none().items_center()
            .child(h_flex().id(`app-${a.address}`).w(16).mr(6).flex_none().justify_center()
                .when(row.children.length > 0 && !row.forced, el => el.on_click(fold))
                .child(appIcon(t, a.program, 15)))
            .child(h_flex().flex_1().min_w(0).gap(5).items_center()
                .child(div().min_w(0).max_w(row.detail ? Math.min(112, width * 0.28) : width).truncate()
                    .font_medium().text_color(a.status === "idle" && !a.focused ? t.muted : t.foreground).child(row.title))
                .when(Boolean(row.detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(secondary).child(`· ${row.detail}`))))
            .when(Boolean(row.machine) && !compact, el => el.child(div().ml(4).max_w(52).truncate().text_size(10.5).text_color(secondary).child(row.machine)))
            .when(row.children.length > 0, el => el.child(this.helperToggle(t, row, fold)))
            // No reflow on hover. At narrow widths the pin borrows the age slot.
            .when(!compact, el => el.child(h_flex().w(20).flex_none().items_center().justify_center()
                .when(hovered || a.pinned, slot => slot.child(this.pin(t, a)))))
            .child(h_flex().w(34).mr(4).flex_none().items_center().justify_end().child(compact && hovered ? this.pin(t, a) : age))
            .child(mark(t, a.status));
        return v_flex().id(`agent-${a.address}`).h(row.pane ? 46 : 30).px(8).flex_none().cursor_pointer()
            .when(a.focused, el => el.bg(t.selected))
            .hover(s => s.bg(a.focused ? t.selected : t.hover)).tooltip(hint).accessibility_label(hint)
            .on_hover((over, cx) => {
                if (over) this.hovered = a.address;
                else if (this.hovered === a.address) this.hovered = null;
                cx.notify();
            })
            .on_click(() => run("pane.focus", {pane: a.pane}))
            .child(line)
            .when(Boolean(row.pane), el => el.child(paneLine(secondary, row.pane, width, 22)));
    }

    pin(t, a) {
        const label = a.pinned ? "Unpin" : "Pin to the top";
        return h_flex().id(`pin-${a.address}`).size(20).flex_none().items_center().justify_center().text_color(t.muted)
            .hover(s => s.text_color(t.foreground)).tooltip(label).accessibility_label(label)
            .on_click((_e, cx) => {
                cx.stop_propagation();
                this.hovered = null;
                run("terminal.pin", {terminal: a.address, pinned: !a.pinned});
                cx.notify();
            })
            .child(icon(a.pinned && this.hovered === a.address ? "pin-off" : "pin", 13));
    }

    helperToggle(t, row, fold) {
        const label = row.forced ? "A helper needs you" : row.folded ? "Show helpers" : "Hide helpers";
        return h_flex().id(`helpers-${row.agent.address}`).w(28).h(20).flex_none().items_center().justify_center()
            .text_size(11).text_color(row.folded ? t[row.childStatus] ?? t.muted : t.muted)
            .tooltip(label).accessibility_label(label)
            .when(!row.forced, el => el.hover(s => s.text_color(t.foreground)).on_click(fold))
            .child(icon(row.folded ? "chevron-right" : "chevron-down", 11))
            .when(row.folded, el => el.child(div().min_w(0).truncate().child(String(row.children.length))));
    }

    helperRow(t, parent, child, shown, width) {
        const k = child.terminal;
        const name = k.name || k.template || k.program?.name || k.address;
        const hint = tooltip(name, child.status, child.pane);
        const color = k.address === shown || child.status === "blocked" ? t.foreground : t.muted;
        const lines = child.lines.slice(width < 220 ? -2 : -5);
        const line = h_flex().h(26).pl(22).flex_none().items_center()
            .children(lines.map(segment => div().self_start().w(9).h(13).mr(4).flex_none()
                .when(Boolean(segment), el => el.border_l(1).border_color(t.input))
                .when(segment === "└" || segment === "├", el => el.border_b(1))))
            .child(h_flex().w(16).mr(6).flex_none().justify_center().child(appIcon(t, k.program, 14)))
            .child(div().flex_1().min_w(0).truncate().text_color(color).child(name))
            .child(mark(t, child.status));
        return v_flex().id(`helper-${parent}-${k.address}`).h(child.pane ? 46 : 26).px(8).flex_none().cursor_pointer()
            .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(k.address === shown ? t.selected : t.hover))
            .tooltip(hint).accessibility_label(hint)
            .on_click(() => run(child.kept ? "pane.focus" : "terminal.peek", {terminal: k.address}))
            .child(line)
            .when(Boolean(child.pane), el => el.child(paneLine(color, child.pane, width, 44 + 13 * lines.length)));
    }

    railRow(t, row, index) {
        const a = row.agent;
        // Priority includes helper urgency, but a rail click focuses only this agent.
        const hint = tooltip(`${a.space_name} · ${a.tab_name}`, a.status, null);
        return h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).gap(3)
            .items_center().cursor_pointer().tooltip(hint).accessibility_label(hint)
            .when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(a.focused ? t.selected : t.hover))
            .on_click(() => run("pane.focus", {pane: a.pane}))
            .child(h_flex().flex_1().min_w(0).justify_end().child(a.program?.icon ? appIcon(t, a.program, 15) :
                div().text_color(a.focused ? t.foreground : t.muted).child(String(index + 1))))
            .child(mark(t, a.status)));
    }
}

function paneLine(color, pane, width, indent) {
    // Cap the folder, not the branch: short basenames leave room for a long ref.
    const available = width - 32 - 28 - 12 - 16; // outer padding, Pane, two gaps, branch icon + gap
    const inset = Math.min(indent, available - 50);
    const folderLimit = Math.floor((available - inset) / 2);
    return h_flex().h(17).pl(inset).gap(6).flex_none().items_center().text_size(11.5).text_color(color)
        .child(div().flex_none().font_medium().child("Pane"))
        .when(Boolean(pane.folder), el => el.child(div().max_w(pane.branch ? folderLimit : width).min_w(0)
            .truncate().text_ellipsis_middle().child(pane.folder)))
        .when(Boolean(pane.branch), el => el.child(h_flex().flex_1().min_w(0).gap(4).items_center().justify_end()
            .child(icon("git-branch", 12))
            .child(div().min_w(0).truncate().text_ellipsis_middle().child(pane.branch))));
}

function tooltip(name, status, pane) {
    return [[name, statusNames[status]].filter(Boolean).join(" · "), pane?.cwd && `Pane folder: ${pane.cwd}`,
        pane?.branch && `Pane branch: ${pane.branch}`].filter(Boolean).join("\n");
}

function mark(t, status) {
    const slot = h_flex().w(16).h(16).flex_none().justify_center().items_center();
    if (status === "blocked") return slot.bg(t.blocked).text_color(t.chrome).font_semibold().text_size(12).child("!");
    if (status === "working") return slot.child(icon("spinner", 12).text_color(t.working).spin(900));
    if (status === "done") return slot.child(div().size(7).rounded_full().bg(t.done));
    if (status === "idle") return slot.child(div().size(7).rounded_full().border(1.5).border_color(t.idle ?? t.muted));
    return slot;
}

function icon(name, size) {
    return svg(`mods/workspace-chrome/${name}.svg`).size(size).flex_none();
}

function appIcon(t, program, size) {
    if (!program?.icon) return div();
    return program.tint ? svg(program.icon).size(size).flex_none().text_color(t.foreground) : image(program.icon).size(size).flex_none();
}

function sidebar(node) {
    if (node?.id === "sidebar") return node;
    for (const child of node?.children ?? []) {
        const match = sidebar(child);
        if (match) return match;
    }
}

function expandSidebar(root) {
    const remembered = name => shared(JSON.stringify(["sidebar.width", name]));
    const source = root?.cloned_from?.name;
    const px = [remembered(shared("layout")), source && remembered(source), shared("sidebar.width")]
        .find(value => typeof value === "number" && value >= 160) ?? 268;
    run("layout.resize", {id: "sidebar", px});
}
