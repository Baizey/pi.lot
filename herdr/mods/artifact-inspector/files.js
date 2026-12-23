import { unlink } from "fs/promises";
import { appHome, exec, readTextFile } from "herdr";
import { describe, format } from "./document.js";
import { MOD } from "./link.js";

/** @param {import("./link.js").Target} target @returns {Promise<import("./document.js").Document>} */
export async function readDocument(target) {
    const kind = format(target.path);
    if (kind === "video") return { error: "Video playback is not available in the native inspector." };
    if (kind !== "image" && kind !== "html") {
        try {
            return describe(await readTextFile(target.path), target);
        } catch {
            return { error: "Cannot read this file. Check access, UTF-8 encoding and size (1 MiB maximum read)." };
        }
    }

    const home = appHome();
    try {
        const result = await exec("/usr/bin/python3", [
            "-I", "-B", `${home}/mods/${MOD}/render.py`, kind, target.path, home
        ], { timeout: 8000 });
        if (result.code !== 0) return { error: "Local preview helper failed or hit a resource limit." };
        const data = JSON.parse(result.stdout);
        if (typeof data.error === "string") return { error: data.error };
        if (kind === "html") {
            if (typeof data.source !== "string" || !Array.isArray(data.blocks) || data.blocks.length > 256
                || !data.blocks.every(isBlock)) {
                throw new Error("Invalid reader output");
            }
            return describe(data.source, target, data.blocks);
        }
        // Only accept an owned cache filename. This path is used for deletion too.
        const { asset, width, height } = data;
        if (typeof asset !== "string" || !/^preview-[a-z0-9_]+\.png$/.test(asset)
            || ![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 16384)
            || width * height > 16_000_000) throw new Error("Invalid raster output");
        return { photo: { asset: `data/${MOD}/${asset}`, width, height } };
    } catch {
        return { error: "Preview helper unavailable. Check system Python and the inspector installation." };
    }
}

/** @param {unknown} block */
function isBlock(block) {
    return typeof block === "object" && block !== null && "tag" in block && typeof block.tag === "string"
        && "text" in block && typeof block.text === "string" && block.text.length <= 4096;
}

/** @param {import("./document.js").Document} doc */
export async function discard(doc) {
    if (!doc?.photo) return;
    try { await unlink(`${appHome()}/${doc.photo.asset}`); }
    catch { /* Already removed or inaccessible. Never delete another pane's assets. */ }
}
