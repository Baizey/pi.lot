import { randomUUID } from "node:crypto";
import {
    closeSync, constants, fstatSync, openSync, readlinkSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync
} from "node:fs";
import { dirname, extname, normalize, relative } from "node:path";

const viewer = "https://viewer.invalid/";
const artifact = "https://artifact.invalid/";
const documentURL = artifact + "index.html";
const mediaURL = viewer + "video";
const MiB = 1 << 20;
const chunk = 2 * MiB;
const types = new Map(Object.entries({
    css: "text/css", js: "text/javascript", mjs: "text/javascript",
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp",
    avif: "image/avif", webp: "image/webp", svg: "image/svg+xml", ico: "image/x-icon",
    ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
    mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg"
}));
const permissions = [
    "accelerometer", "autoplay", "bluetooth", "camera", "clipboard-read", "clipboard-write", "display-capture",
    "encrypted-media", "fullscreen", "geolocation", "gyroscope", "hid", "idle-detection", "local-fonts",
    "local-network-access", "magnetometer", "microphone", "midi", "payment", "picture-in-picture",
    "publickey-credentials-get", "screen-wake-lock", "serial", "speaker-selection", "usb", "web-share", "xr-spatial-tracking"
].map(name => `${name}=()`).join(", ");
const lockdown = "default-src 'none'; base-uri 'none'; form-action 'none'; worker-src 'none'; connect-src 'none'; ";
const sandbox = lockdown + `sandbox allow-scripts; frame-ancestors ${viewer}; frame-src 'none'; `
    + `style-src 'unsafe-inline' ${artifact}; script-src 'unsafe-inline' ${artifact}; `
    + `img-src data: ${artifact}; font-src data: ${artifact}; media-src data: ${artifact}`;

export class PreviewError extends Error {}

// One page per disposable, offline browser context. Never install a binding in the HTML viewer.
export async function openContent(context, { kind, path, assets = [], preferences }) {
    if (!Array.isArray(assets) || assets.length > 64) throw new PreviewError("Select at most 64 local assets.");
    const html = kind === "html";
    path = localPath(path);
    assets = Array.from(assets, localPath);
    if (!html) preferences = localPath(preferences);
    if (!html && (kind !== "video" || assets.length || !/\.(mp4|webm)$/i.test(path))) {
        throw new PreviewError("Select an MP4 or WebM video without additional files.");
    }
    const files = html ? snapshot(path, assets) : null;
    const video = html ? null : openRegular(path, 128 * MiB);
    let page;
    try {
        page = await context.newPage();
        if (video) page.once("close", video.close);
        page.on("popup", popup => popup.close().catch(() => {}));
        page.on("download", download => download.cancel().catch(() => {}));
        page.on("filechooser", chooser => chooser.setFiles([]).catch(() => {}));
        if (html) {
            // ICE isn't covered by connect-src. Also deny DNS/network access at browser launch.
            await context.addInitScript(() => {
                for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection", "WebTransport"]) {
                    Object.defineProperty(globalThis, key, { value: undefined, configurable: false, writable: false });
                }
            });
        }
        await context.route(/.*/, router(page, files, video));
        await page.goto(viewer, { waitUntil: "load", timeout: 10000 });
        if (video) await preparePlayer(page, preferences);
        return page;
    } catch (error) {
        video?.close();
        await page?.close().catch(() => {});
        if (error instanceof PreviewError) throw error;
        throw new PreviewError("Chromium could not open this preview.");
    }
}

function router(page, files, video) {
    let opened = false;
    let frame;
    let pending = 0;
    return async route => {
        let bytes = 0;
        try {
            const request = route.request();
            if (request.method() !== "GET" || page.isClosed()) return await route.abort();
            const url = request.url();
            const source = request.frame();
            const main = page.mainFrame();
            if (request.isNavigationRequest()) {
                if (!opened && source === main && url === viewer) {
                    opened = true;
                    return await route.fulfill(shell(!!video));
                }
                if (files && opened && !frame && source.parentFrame() === main && url === documentURL) {
                    frame = source;
                    return await route.fulfill({ contentType: "text/html; charset=utf-8", body: files.document,
                        headers: headers(sandbox) });
                }
                return await route.abort();
            }
            if (video && opened && source === main && url === mediaURL && request.resourceType() === "media") {
                return await route.fulfill(mediaResponse(video, request.headers().range));
            }
            if (!frame || source !== frame || !url.startsWith(artifact)) return await route.abort();
            // URL parsing ends at a lookup in a snapshot, never a filesystem operation.
            const file = files.assets.get(decodeURIComponent(new URL(url).pathname.slice(1)));
            if (!file || pending + file.body.length > 32 * MiB) return await route.abort();
            bytes = file.body.length;
            pending += bytes;
            // Modules and fonts in a sandboxed (opaque-origin) frame require CORS.
            return await route.fulfill({ ...file, headers: { ...headers(sandbox), "access-control-allow-origin": "*" } });
        } catch {
            // A navigation can be cancelled or its frame detached during interception.
            await route.abort().catch(() => {});
        } finally {
            pending -= bytes;
        }
    };
}

function headers(policy) {
    return {
        "content-security-policy": policy, "permissions-policy": permissions, "referrer-policy": "no-referrer",
        "x-dns-prefetch-control": "off", "x-content-type-options": "nosniff", "cache-control": "no-store"
    };
}

function shell(video) {
    const allow = video ? "media-src 'self'" : `frame-src ${documentURL}`;
    const element = video
        ? '<video controls muted playsinline preload="auto" disablepictureinpicture disableremoteplayback controlslist="nodownload noremoteplayback nofullscreen"></video>'
        : `<iframe sandbox="allow-scripts" src="${documentURL}"></iframe>`;
    return {
        contentType: "text/html; charset=utf-8",
        headers: headers(lockdown + `frame-ancestors 'none'; style-src 'unsafe-inline'; ${allow}`),
        body: `<!doctype html><style>html,body,video,iframe{width:100%;height:100%;margin:0;border:0;display:block}
            video{background:black;object-fit:contain}</style>${element}`
    };
}

function snapshot(path, assets) {
    if (!/\.html?$/i.test(path)) throw new PreviewError("Select a local HTML file.");
    const document = readRegular(path, 8 * MiB);
    const selected = new Map();
    let remaining = 32 * MiB - document.length;
    for (const asset of assets) {
        const name = relative(dirname(path), asset);
        const contentType = types.get(extname(asset).slice(1).toLowerCase());
        if (!contentType || name.startsWith("../") || selected.has(name)) {
            throw new PreviewError("Select styles, scripts, fonts, images or media within the HTML folder.");
        }
        const body = readRegular(asset, remaining);
        remaining -= body.length;
        selected.set(name, { contentType, body });
    }
    return { document, assets: selected };
}

function readRegular(path, limit) {
    const file = openRegular(path, limit);
    try { return file.read(0, file.size); }
    finally { file.close(); }
}

function localPath(path) {
    // Herdr can pass /folder/./file. Never fold '..' across a possible symlink.
    if (typeof path !== "string" || path.length > 4096 || !path.startsWith("/") || path.split("/").includes("..")
        || /\/\.?$/.test(path) || /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(path)) {
        throw new PreviewError("Choose an absolute, local file path.");
    }
    const clean = normalize(path);
    if (/^\/(dev|proc|sys)(\/|$)/.test(clean)) throw new PreviewError("Choose a local file, not a system device.");
    // On Fedora Atomic clicks and picks may use different spellings of the same home.
    if (clean.startsWith("/home/")) {
        try {
            if (realpathSync.native("/home") === "/var/home") return `/var${clean}`;
        } catch { throw new PreviewError("Cannot access the local home directory."); }
    }
    return clean;
}

function openRegular(path, limit) {
    // Linux O_PATH pins the choice without opening a device or waiting on a FIFO.
    // Reopen that inode, not a path that could have changed since inspection.
    const O_PATH = 0o10000000;
    let pin;
    try {
        pin = openSync(path, O_PATH | constants.O_NOFOLLOW);
        const handle = `/proc/self/fd/${pin}`;
        const actual = readlinkSync(handle);
        const info = fstatSync(pin);
        if (!info.isFile() || actual !== path) {
            throw new PreviewError("Choose a regular file, not a link or device.");
        }
        if (!info.size || info.size > limit) {
            throw new PreviewError("File empty or too large. Limits: 8 MiB HTML, 32 MiB with assets, 128 MiB video.");
        }
        let fd = openSync(handle, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
        return {
            size: info.size,
            contentType: types.get(extname(path).slice(1).toLowerCase()),
            read(start, length) {
                const data = Buffer.alloc(length);
                if (readSync(fd, data, 0, length, start) !== length) throw new PreviewError("File changed during preview.");
                return data;
            },
            close() {
                if (fd !== undefined) closeSync(fd);
                fd = undefined;
            }
        };
    } catch (error) {
        if (error instanceof PreviewError) throw error;
        throw new PreviewError("Cannot open the selected local file. Check access and try again.");
    } finally {
        if (pin !== undefined) closeSync(pin);
    }
}

function mediaResponse(video, range) {
    const { size, contentType } = video;
    const headers = { "accept-ranges": "bytes", "cache-control": "no-store", "x-content-type-options": "nosniff" };
    if (!range && size <= chunk) return { status: 200, contentType, headers, body: video.read(0, size) };
    // Chromium probes with bytes=0- and continues from the end of each partial response.
    const match = /^bytes=(\d{0,15})-(\d{0,15})$/.exec(range);
    if (match && (match[1] || match[2])) {
        const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
        const last = match[1] && match[2] ? Number(match[2]) : size - 1;
        const end = Math.min(last, size - 1, start + chunk - 1);
        if (start <= end) {
            headers["content-range"] = `bytes ${start}-${end}/${size}`;
            return { status: 206, contentType, headers, body: video.read(start, end - start + 1) };
        }
    }
    headers["content-range"] = `bytes */${size}`;
    return { status: 416, headers, body: "" };
}

async function preparePlayer(page, preferences) {
    await page.exposeBinding("saveAudio", ({ frame }, settings) => {
        if (frame !== page.mainFrame() || frame.url() !== viewer || !validAudio(settings)) return;
        const { volume, muted } = settings;
        const temp = `${preferences}.${randomUUID()}.tmp`;
        try {
            writeFileSync(temp, JSON.stringify({ volume, muted }), { flag: "wx", mode: 0o600 });
            renameSync(temp, preferences);
        } catch (error) {
            if (error.code !== "EEXIST") {
                try { unlinkSync(temp); } catch { /* No temporary file to remove. */ }
            }
            console.warn("Could not save inspector audio settings.");
        }
    });
    const playable = await page.evaluate(({ url, volume, muted }) => new Promise(resolve => {
        const video = document.querySelector("video");
        video.volume = volume;
        video.muted = muted;
        video.onvolumechange = () => {
            if (volume === video.volume && muted === video.muted) return;
            volume = video.volume;
            muted = video.muted;
            window.saveAudio({ volume, muted });
        };
        const timer = setTimeout(() => resolve(false), 8000);
        video.onerror = video.onloadeddata = () => {
            clearTimeout(timer);
            resolve(!video.error && video.videoWidth > 0);
        };
        video.focus();
        video.src = url;
    }), { ...loadAudio(preferences), url: mediaURL });
    if (!playable) throw new PreviewError("Chromium could not play this video. Check the file and codec support.");
}

function loadAudio(path) {
    try {
        const settings = JSON.parse(readRegular(path, 1024).toString());
        if (validAudio(settings)) return { volume: settings.volume, muted: settings.muted };
    } catch { /* First run or damaged settings: start quietly. */ }
    return { volume: 0.25, muted: true };
}

function validAudio(value) {
    return Number.isFinite(value?.volume) && value.volume >= 0 && value.volume <= 1 && typeof value.muted === "boolean";
}
