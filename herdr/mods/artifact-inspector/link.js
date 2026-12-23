import { checking, focused, notify, panes, run } from "herdr";
import { format, localPath } from "./document.js";

/** @typedef {{path: string, line?: number, column?: number}} Target */
export const MOD = "artifact-inspector";

// The link handler and null-props panes share per-mod localStorage. Never put
// document content or a path into shared state, commands or saved pane props.
const KEY = "artifact-inspector.next";

/** @param {import("herdr").LinkClick} click */
export function handleLink({ link, source }) {
    if (checking() || link.kind !== "file" || source.machine !== null || !source.tab || !source.pane) return "pass";
    const target = linkTarget(link);
    if (!target) return "pass";
    const before = focused();
    if (!before?.pane || before.tab !== source.tab || before.space !== source.space) return "pass";
    const tab = panes().filter(p => p.tab === source.tab);
    if (!tab.some(p => p.pane === source.pane && p.terminal)) return "pass";
    if (tab.some(p => p.zoomed)) {
        notify({ title: "Unzoom this tab to inspect beside chat" });
        return "handled";
    }
    if (tab.filter(p => p.mod === MOD).length > 1) {
        notify({ title: "Multiple inspectors in this tab", body: "Keep one for link clicks, or use Open in a specific inspector." });
        return "handled";
    }

    try {
        localStorage.setItem(KEY, JSON.stringify({ tab: source.tab, target, time: Date.now() }));
        if (tab.some(p => p.mod === MOD)) {
            run(`${MOD}.inspect`);
        } else {
            run("pane.split", { direction: "right", pane: source.pane, mod: MOD });
            // No focus:false for splits. Restore in command order, never after I/O.
            run("pane.focus", { pane: before.pane });
        }
    } catch {
        localStorage.removeItem(KEY);
        notify({ title: "Could not open the inspector", body: "Check that the tab is still available.", level: "warning" });
    }
    return "handled";
}

/** @param {string} tab */
export function takeRequest(tab) {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    let request;
    try { request = JSON.parse(raw); } catch { /* discard invalid or incomplete writes below */ }
    const age = Date.now() - request?.time;
    if (!Number.isFinite(age) || age < 0 || age > 10000) {
        localStorage.removeItem(KEY);
        return null;
    }
    if (!tab || tab !== request.tab) return null;
    localStorage.removeItem(KEY);
    return linkTarget(request.target);
}

/** @param {Target} input @returns {Target | null} */
function linkTarget(input) {
    if (!localPath(input?.path)) return null;
    const { path, line, column } = input;
    const kind = format(path);
    if (kind === "video") return /\.(mp4|webm)$/i.test(path) ? { path } : null;
    if (kind !== "markdown" && kind !== "html") return null;
    if (!Number.isSafeInteger(line) || line < 1) return { path };
    return Number.isSafeInteger(column) && column > 0 ? { path, line, column } : { path, line };
}
