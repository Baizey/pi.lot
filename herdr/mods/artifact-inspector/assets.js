// Limit the number of decoded image keys even if a filesystem watcher stalls.
// A slot is unlinked after 12 frames, then has 8 frames to evict before reuse.
/** @param {number} number */
export function frameFile(number) {
    return "frame-" + (number % 20) + ".jpg";
}

// Shared by the native picker and the offline Chromium response handler.
export const assetTypes = new Map(Object.entries({
    css: "text/css", js: "text/javascript", mjs: "text/javascript",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp",
    avif: "image/avif", webp: "image/webp", svg: "image/svg+xml", ico: "image/x-icon",
    ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
    mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg"
}));
