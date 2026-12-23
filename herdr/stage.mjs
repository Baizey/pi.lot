import {copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";

// Only layout declarations are inputs. Do not copy the user's saved clicks,
// sessions, mod data, settings or other files from the app home.
export function pilotLayout(base) {
    const layout = structuredClone(base);
    const matches = [];
    function findAgents(node) {
        if (node.id === "agents") matches.push(node);
        for (const child of node.children ?? []) findAgents(child);
    }
    findAgents(layout);
    const [agents] = matches;
    if (matches.length !== 1 || agents.type !== "block" || agents.content?.mod !== "sheet-side"
        || agents.content.props?.part !== "agents") {
        throw new Error("Expected one stock Agents block. Choose main.json or a compatible personal layout.");
    }
    const handlers = layout.link_handlers ?? [];
    if (!Array.isArray(handlers) || !handlers.every(name => typeof name === "string")) {
        throw new Error("Expected a list of link handler names.");
    }
    agents.content = {mod: "pilot-agents"};
    layout.title = "pi.lot";
    layout.link_handlers = handlers.includes("artifact-inspector") ? handlers : [...handlers, "artifact-inspector"];
    return layout;
}

export function stage(layoutFile, destination) {
    const layout = pilotLayout(JSON.parse(readFileSync(layoutFile, "utf8")));
    // Fail on an existing destination, including a symlink. A staging run never
    // merges into the app home or overwrites a previous build.
    mkdirSync(destination, {mode: 0o700});
    mkdirSync(join(destination, "layouts"));
    mkdirSync(join(destination, "mods"));
    for (const name of ["pilot-agents", "artifact-inspector"]) {
        const source = join(import.meta.dirname, "mods", name);
        const target = join(destination, "mods", name);
        mkdirSync(target);
        for (const file of readdirSync(source, {withFileTypes: true})) {
            if (!file.isFile() || !/^(?:mod\.json|[\w-]+\.(?:m?js|py))$/.test(file.name)) continue;
            copyFileSync(join(source, file.name), join(target, file.name));
        }
    }
    copyFileSync(join(import.meta.dirname, "LICENSE-Herdr"), join(destination, "mods", "pilot-agents", "LICENSE-Herdr"));
    writeFileSync(join(destination, "layouts", "pilot.json"), JSON.stringify(layout, null, 2) + "\n");
}

if (import.meta.main) {
    if (process.argv.length !== 4) throw new Error("Usage: node herdr/stage.mjs <base-layout.json> <new-directory>");
    stage(process.argv[2], process.argv[3]);
}
