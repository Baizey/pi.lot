import assert from "node:assert/strict";
import test from "node:test";
import {AgentList, elapsed} from "../mods/pilot-agents/model.js";

const now = 1_800_000_000_000;
const program = {agent: true, key: "pi", name: "Pi"};

function agent(address, props = {}) {
    return {
        address, program, pane: `pane-${address}`, tab: `tab-${address}`, space: "s", space_name: "Studio",
        title: `Title ${address}`, pinned: false, status: "working", since: now - 60_000, seq: 1, ...props,
    };
}

function pane(a, props = {}) {
    return {pane: a.pane, terminal: a.address, program, tab: a.tab, title: a.title, cwd: "/work/desk", branch: "main", ...props};
}

function data(agents, props = {}) {
    return {agents, terminals: [], panes: [], spaces: [], priority: false, rail: false, foldHelpers: false, ...props};
}

function storage() {
    const values = new Map();
    return {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value)};
}

test("pane observations require the exact pane, qualified address and tab; never borrow tab or space Git info", () => {
    const list = new AgentList();
    const a = agent("remote/t1", {tab: "remote/tab", pane: "remote/pane"});
    const spaces = [{tabs: [{id: a.tab, name: "Desk", named: true}], branch: "wrong", folder: "/guess"}];
    const observe = panes => list.snapshot(data([a], {panes, spaces}), now).ordered[0].pane;
    assert.equal(observe([]), null);
    for (const mismatch of [{terminal: null}, {terminal: "t1"}, {pane: "other"}, {tab: "other"}, {cwd: null, branch: null}]) {
        assert.equal(observe([pane(a, mismatch)]), null);
    }
    assert.deepEqual(observe([pane(a, {terminal: "other", pane: "lead", branch: "wrong"}), pane(a)]),
        {cwd: "/work/desk", folder: "desk", branch: "main"});
    assert.deepEqual(observe([pane(a, {cwd: "/dir\nname", branch: null})]), {cwd: "/dir�name", folder: "dir�name", branch: ""});
    assert.deepEqual(observe([pane(a, {cwd: null, branch: "fix/\u202eside"})]), {cwd: "", folder: "", branch: "fix/�side"});
});

test("the visible folder is the cwd basename, not an inferred repository or parent path; tooltips retain the path", () => {
    const list = new AgentList();
    const a = agent("a");
    for (const [cwd, folder] of [["/", "/"], ["/work/atlas/", "atlas"], ["/work/atlas/subdir", "subdir"],
        ["C:\\", "C:\\"], ["C:\\dev\\atlas", "atlas"], ["/work/literal\\name", "literal\\name"]]) {
        const snapshot = list.snapshot(data([a], {panes: [pane(a, {cwd})]}), now);
        assert.deepEqual(snapshot.ordered[0].pane, {cwd, folder, branch: "main"});
    }
});

test("tab labels respect named tabs, split titles and duplicate automatic numbers independently of pane metadata", () => {
    const list = new AgentList();
    const a = agent("a", {title: "[ ! ] First"});
    const b = agent("b", {tab: a.tab, title: "Second"});
    const spaces = [{tabs: [{id: a.tab, name: "Release", named: true}]}];
    const panes = [pane(a), pane(b, {cwd: "/work/mailer", branch: "fix/mail"})];
    const single = list.snapshot(data([a], {spaces, panes}), now);
    assert.equal(single.ordered[0].title, "Release");
    const split = list.snapshot(data([a, b], {spaces, panes}), now);
    assert.deepEqual(split.ordered.map(row => [row.title, row.pane.branch]), [["First", "main"], ["Second", "fix/mail"]]);
    const c = agent("c", {title: "/work/desk"});
    const d = agent("d", {title: "Pi"});
    const tabs = [c, d].map((a, i) => ({id: a.tab, name: String(i + 1), named: false}));
    const automatic = {panes: [pane(c), pane(d)], spaces: [{tabs}]};
    assert.equal(list.snapshot(data([c], automatic), now).ordered[0].title, "Pi");
    assert.deepEqual(list.snapshot(data([c, d], automatic), now).ordered.map(row => row.title), ["1", "2"]);
});

test("priority and pinned navigation retain all section members, including folded Idle", () => {
    const list = new AgentList();
    const agents = [agent("a"), agent("b", {status: "idle"}), agent("c", {seq: 3}), agent("d", {pinned: true}),
        agent("e", {status: "done"}), agent("f", {status: "blocked"}), agent("g", {since: now})];
    const priority = list.snapshot(data(agents, {priority: true}), now);
    assert.deepEqual(priority.ordered.map(row => row.agent.address), ["d", "f", "e", "g", "c", "a", "b"]);
    assert.deepEqual(priority.groups.map(g => g.label), ["Pinned", "Needs you", "Done", "Working", "Idle"]);
    assert.equal(priority.groups.at(-1).open, false);
    assert.equal(priority.needs, 0);
    assert.equal(priority.ordered[1].title, "Studio");
    assert.equal(priority.ordered[1].detail, "Title f");
    const grouped = list.snapshot(data(agents), now);
    assert.deepEqual(grouped.ordered.map(row => row.agent.address), ["d", "a", "b", "c", "e", "f", "g"]);
    assert.deepEqual(grouped.groups.map(g => g.label), ["Pinned", "Studio"]);
    assert.equal(grouped.needs, 1);
    assert.equal(grouped.ordered[0].title, "Studio");
    assert.equal(grouped.ordered[1].title, "Title a");
    list.toggleGroup(grouped.groups[1]);
    const folded = list.snapshot(data(agents), now);
    assert.equal(folded.groups[1].open, false);
    assert.equal(folded.groups[1].top, "blocked");
    assert.equal(folded.ordered.length, agents.length);
});

test("grouped mode keeps like-named spaces separate, even when both machines report the same local id", () => {
    const list = new AgentList();
    const agents = [agent("a"), agent("remote/a", {space: "remote/s", status: "blocked"})];
    const state = data(agents);
    const first = list.snapshot(state, now);
    assert.equal(first.groups.length, 2);
    assert.equal(first.ordered[1].machine, "remote");
    list.toggleGroup(first.groups[0]);
    agents[0].status = "done";
    const updated = list.snapshot(state, now + 60_000);
    assert.deepEqual(updated.groups.map(g => g.open), [false, true]);
    assert.deepEqual(updated.ordered.map(row => row.agent.address), ["a", "remote/a"]);
});

test("a blocked grandchild overrides folding; kept helpers get only their own pane, and remain accessible on the rail", () => {
    const list = new AgentList();
    const parent = agent("a", {status: "idle"});
    const kept = agent("b", {status: "done"});
    const terminals = [
        {address: "b", parent: "a", state: "live", status: "idle"},
        {address: "c", parent: "b", state: "live", status: "error"},
        {address: "d", parent: "a", state: "live", status: "done"},
        {address: "e", parent: "a", state: "exited", status: "error"},
    ];
    const props = {terminals, panes: [pane(parent), pane(kept, {branch: "fix/kept"})], priority: true, foldHelpers: true};
    const snapshot = extra => list.snapshot(data([parent, kept], {...props, ...extra}), now);
    const model = snapshot();
    assert.equal(model.groups[0].label, "Needs you");
    assert.equal(model.ordered.length, 1);
    const [row] = model.ordered;
    assert.equal(row.forced, true);
    assert.equal(row.folded, false);
    assert.deepEqual(row.children.map(child => [child.kept, child.status, child.pane?.branch]),
        [[true, "done", "fix/kept"], [false, "blocked", undefined], [false, "idle", undefined]]);
    assert.deepEqual(snapshot({rail: true}).ordered.map(item => item.agent.address), ["a", "b"]);
    list.toggleHelpers(row);
    terminals[1].status = "idle";
    assert.equal(snapshot().ordered[0].folded, true);
    assert.equal(snapshot().groups[0].label, "Idle");
    kept.pinned = true;
    assert.deepEqual(snapshot().ordered.map(item => item.agent.address), ["b", "a"]);
});

test("reopening remembers helper/Idle choices and fallback age, not titles or pane data", () => {
    const store = storage();
    store.setItem("agent.history", "not JSON");
    const list = new AgentList(store);
    const a = agent("a", {status: "done", since: null});
    const state = data([a], {priority: true, panes: [pane(a)], terminals: [{address: "b", parent: "a", state: "live", status: "idle"}]});
    const first = list.snapshot(state, now);
    list.toggleHelpers(first.ordered[0]);
    a.status = "idle";
    list.toggleGroup(list.snapshot(state, now + 60_000).groups[0]);
    const next = new AgentList(store).snapshot(state, now + 120_000);
    assert.equal(next.ordered[0].since, now);
    assert.equal(next.ordered[0].folded, true);
    assert.equal(next.groups[0].open, true);
    assert.doesNotMatch(store.getItem("agent.history"), /Title|work|desk|main/);
    a.status = "working";
    assert.equal(list.snapshot(state, now + 180_000).ordered[0].since, now + 180_000);
    assert.deepEqual([0, 60_000, 3600_000, 86400_000].map(elapsed), ["<1m", "1m", "1h", "1d"]);
});
