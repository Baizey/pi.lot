import { assetTypes } from "./assets.js";
import { flowchart } from "./flowchart.js";

/**
 * @typedef {import("./link.js").Target} Target
 * @typedef {{tag: string, text: string}} Block
 * @typedef {{asset: string, width: number, height: number}} Photo
 * @typedef {{source?: string, markdown?: string, blocks?: Block[], chart?: import("./flowchart.js").Chart,
 *   photo?: Photo, location?: ReturnType<typeof locate>, note?: string, error?: string}} Document
 */

// Only Herdr-resolved local paths or explicit picks/drops. No interpretation
// of terminal text, raw URLs, HTML attributes or Markdown destinations.
/** @param {string} path */
export function localPath(path) {
    return typeof path === "string" && path.length <= 4096 && /^\/(?!\/)/.test(path)
        && !/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(path)
        && !/^\/(?:dev|proc|sys)(?:\/|$)/.test(path);
}

/** @param {string} path */
export function format(path) {
    if (/\.(md|markdown)$/i.test(path)) return "markdown";
    if (/\.(png|jpe?g|gif|webp|bmp)$/i.test(path)) return "image";
    if (/\.html?$/i.test(path)) return "html";
    if (/\.(mmd|mermaid)$/i.test(path)) return "diagram";
    if (/\.(mp4|mov|webm|mkv|avi|m4v|mpg|mpeg)$/i.test(path)) return "video";
    return "text";
}

// The picker grants individual files, not a directory. Filesystem checks
// (including symlinks) belong to the renderer helper.
/** @param {string} page @param {string} path */
export function pageAsset(page, path) {
    if (!localPath(path)) return false;
    // Clicks may include /./ and use a different spelling of the home directory
    // from the picker. The renderer verifies the actual roots and selected inodes.
    const alias = value => value.replace(/^\/var\/home\//, "/home/");
    const folder = alias(page.slice(0, page.lastIndexOf("/") + 1).replace(/\/(?:\.?\/)+/g, "/"));
    const file = alias(path);
    if (!file.startsWith(folder)) return false;
    const parts = file.slice(folder.length).split("/");
    if (parts.some(part => !part || part.startsWith(".") || part.includes("\\"))) return false;
    const extension = /\.([a-z0-9]+)$/i.exec(parts[parts.length - 1]);
    return !!extension && assetTypes.has(extension[1].toLowerCase());
}

/** @param {string | null} text @param {Target} target @param {Block[]} [blocks] @returns {Document} */
export function describe(text, target, blocks) {
    if (text == null) return { error: "File not found. It may have moved." };
    if (text.length > 256 * 1024) return { error: "Too large for this inspector (256k text limit)." };
    if (/[\x00-\x08\x0e-\x1f]/.test(text)) return { error: "Binary or control data · no text preview." };
    const source = text.replace(/\r\n?/g, "\n");
    if (!source) return { error: "This file is empty." };
    const kind = format(target.path);
    /** @type {Document} */
    const doc = { source, location: locate(source, target) };
    if (kind === "html") {
        if (blocks?.length) doc.blocks = blocks;
        else doc.note = "No reader view · source only";
    } else if (kind === "markdown" || kind === "diagram") {
        if (source.length > 65536 || source.split("\n", 2001).length > 2000) {
            return { ...doc, note: "Large document · source only" };
        }
        if (kind === "markdown") {
            // No image-disable flag on TextView. Break every CommonMark image
            // opener, including reference/shortcut forms, even in examples.
            // The view also disables HTML and overrides all link actions.
            doc.markdown = source.replace(/!\[/g, "⟦image⟧ [");
        }
        const diagram = kind === "diagram" ? source : /^```mermaid[ \t]*\n([\s\S]*?)^```[ \t]*$/m.exec(source)?.[1];
        if (diagram !== undefined) {
            doc.chart = flowchart(diagram);
            if (!doc.chart) doc.note = "Unsupported diagram · see source";
        }
    }
    return doc;
}

// Select the whole requested line in UTF-16 offsets. Report the 1-based
// column as supplied rather than guessing whether it counted bytes or glyphs.
/** @param {string} source @param {Target} target */
function locate(source, { line, column }) {
    if (!line) return null;
    let start = 0;
    for (let n = 1; n < line; n++) {
        const newline = source.indexOf("\n", start);
        if (newline < 0) return { label: `Line ${line} is outside this file (${n} lines)` };
        start = newline + 1;
    }
    let end = source.indexOf("\n", start);
    if (end < 0) end = source.length;
    return {
        label: `L${line}${column ? `:${column}` : ""}`,
        range: { start, end },
        excerpt: source.slice(start, Math.min(end, start + 200)).trim() || "(blank line)"
    };
}
