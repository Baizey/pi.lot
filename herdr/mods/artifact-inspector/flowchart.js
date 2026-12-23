/**
 * A deliberately small data grammar, not a Mermaid runtime. Reject an entire
 * diagram on unknown statements: ignoring an edge can change its meaning.
 * @typedef {{id: string, label: string, decision: boolean, level: number, x: number, y: number}} Node
 * @typedef {{from: Node, to: Node, label: string}} Edge
 * @typedef {{nodes: Node[], edges: Edge[], horizontal: boolean, width: number, height: number}} Chart
 */
export const BOX_WIDTH = 148, BOX_HEIGHT = 38;

/** @param {string} source @returns {Chart | null} */
export function flowchart(source) {
    if (source.length > 16384) return null;
    const statements = source.split(/[;\n]/).map(s => s.trim()).filter(s => s && !/^%%(?!\{)/.test(s));
    const header = /^(?:graph|flowchart)\s+(TD|TB|LR)$/.exec(statements.shift() ?? "");
    if (!header || !statements.length || statements.length > 64) return null;
    /** @type {Map<string, Node>} */
    const nodes = new Map();
    /** @type {Edge[]} */
    const edges = [];
    for (let rest of statements) {
        /** @type {Node | null} */
        let from = null;
        let label = "";
        while (true) {
            // No markup, directives, class attributes, link targets or callbacks.
            const token = /^([a-zA-Z_][\w-]{0,47}?)(?=\s|-->|\[|\{|\(|$)(?:\[([^\[\]<>]{1,80})\]|\{([^{}<>]{1,80})\}|\(([^()<>]{1,80})\))?/.exec(rest);
            if (!token) return null;
            const id = token[1], text = token[2] ?? token[3] ?? token[4];
            const to = nodes.get(id) ?? { id, label: id, decision: false, level: 0, x: 0, y: 0 };
            if (text) {
                to.label = text.replace(/^"(.*)"$/, "$1");
                to.decision = Boolean(token[3]);
            }
            nodes.set(id, to);
            if (from) {
                if (edges.some(edge => edge.from === from && edge.to === to)) return null;
                edges.push({ from, to, label });
            }
            if (nodes.size > 24 || edges.length > 32) return null;
            rest = rest.slice(token[0].length).trimStart();
            if (!rest) break;
            const arrow = /^-->\s*(?:\|([^|<>]{1,32})\|\s*)?/.exec(rest);
            if (!arrow) return null;
            from = to;
            label = arrow[1] ?? "";
            rest = rest.slice(arrow[0].length);
        }
    }
    return layout([...nodes.values()], edges, header[1] === "LR");
}

/** @param {Node[]} nodes @param {Edge[]} edges @param {boolean} horizontal @returns {Chart | null} */
function layout(nodes, edges, horizontal) {
    // Longest-path levels. A cycle or an edge skipping a level would need
    // routing around intervening boxes, so use source instead of drawing it.
    for (let pass = 0; pass < nodes.length; pass++) {
        for (const { from, to } of edges) to.level = Math.max(to.level, from.level + 1);
    }
    if (edges.some(({ from, to }) => to.level !== from.level + 1)) return null;
    const depth = 1 + Math.max(...nodes.map(node => node.level));
    const levels = Array.from({ length: depth }, (_, i) => nodes.filter(node => node.level === i));
    const breadth = Math.max(...levels.map(level => level.length));
    const dx = BOX_WIDTH + (horizontal ? 96 : 26), dy = BOX_HEIGHT + (horizontal ? 30 : 60);
    for (const level of levels) {
        level.forEach((node, i) => {
            const lane = i + (breadth - level.length) / 2;
            node.x = 16 + (horizontal ? node.level : lane) * dx;
            node.y = 16 + (horizontal ? lane : node.level) * dy;
        });
    }
    // Labels are centered in the gap between adjacent levels. Along each
    // lane the smallest non-zero midpoint spacing is half a lane (87 or
    // 34 px), larger than the label (70 or 20 px). Equal midpoints would
    // put a label on top of a different edge, so fall back to source.
    const midpoints = new Map();
    for (const { from, to, label } of edges) {
        const key = `${from.x + to.x}:${from.y + to.y}`;
        if (midpoints.has(key) && (label || midpoints.get(key))) return null;
        midpoints.set(key, label);
    }
    return {
        nodes, edges, horizontal,
        width: 32 + BOX_WIDTH + ((horizontal ? depth : breadth) - 1) * dx,
        height: 32 + BOX_HEIGHT + ((horizontal ? breadth : depth) - 1) * dy
    };
}
