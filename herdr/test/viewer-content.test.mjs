import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import {
    mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openContent, PreviewError } from "../mods/artifact-inspector/content.mjs";

const viewer = "https://viewer.invalid/";
const artifact = "https://artifact.invalid/";
const skip = process.platform !== "linux" && "Needs Linux O_PATH and procfs";

function fixture(t) {
    const dir = mkdtempSync(join(tmpdir(), "viewer-content-"));
    // FUSE can retain a tombstone until the last media handle is closed.
    t.after(async () => {
        for (const page of t.pages ?? []) await page.close();
        rmSync(dir, { recursive: true, force: true });
    });
    const preferences = join(dir, "audio.json");
    function file(name, contents) {
        const path = join(dir, name);
        writeFileSync(path, contents);
        return path;
    }
    return { dir, file, preferences };
}

// Exercise the actual interception handler, including its frame identity checks. No browser here.
function browser(t, playable = true) {
    const main = { url: () => viewer, parentFrame: () => null };
    const child = { parentFrame: () => main };
    const page = Object.assign(new EventEmitter(), {
        mainFrame: () => main,
        isClosed: () => !!page.closed,
        async close() {
            page.closed = true;
            page.emit("close");
        },
        async goto(url) { page.shell = await request(url, { frame: main, navigate: true }); },
        async exposeBinding(name, save) { page.save = save; },
        async evaluate(fn, options) { page.audio = options; return playable; }
    });
    const context = {
        async newPage() { return page; },
        async addInitScript() {},
        async route(pattern, handler) { context.handler = handler; }
    };
    async function request(url, { frame = child, navigate = false, method = "GET", range, type = "stylesheet" } = {}) {
        let response;
        await context.handler({
            request: () => ({
                url: () => url, frame: () => frame, method: () => method, isNavigationRequest: () => navigate,
                resourceType: () => type, headers: () => ({ range })
            }),
            async abort() { response = "blocked"; },
            async fulfill(value) { response = value; }
        });
        return response;
    }
    (t.pages ??= []).push(page);
    return { context, main, child, page, request };
}

test("HTML is an opaque frame; only a snapshot of explicitly selected peers can load", { skip }, async t => {
    const { dir, file } = fixture(t);
    const { context, main, child, page, request } = browser(t);
    const source = `<meta http-equiv="Content-Security-Policy" content="script-src 'none'"><script>bad()</script>`;
    const path = file("private-name.html", source);
    mkdirSync(join(dir, "style"));
    const css = file("style/☀ #1.css", "body{color:red}");
    const js = file("app.mjs", "export default 1;");
    file("secret.css", "private");
    assert.equal(await openContent(context, { kind: "html", path, assets: [css, js] }), page);
    assert.equal(page.save, undefined);
    assert.match(page.shell.body, /<iframe sandbox="allow-scripts"/);
    assert.doesNotMatch(page.shell.body, /private-name|allow-same-origin|script>/);
    assert.match(page.shell.headers["permissions-policy"], /camera=\(\)/);
    const url = /src="([^"]+)"/.exec(page.shell.body)[1];
    assert.ok(url.startsWith(artifact));
    assert.equal(await request(url, { frame: main, navigate: true }), "blocked");
    const document = await request(url, { navigate: true });
    assert.equal(document.body.toString(), source);
    const policy = document.headers["content-security-policy"];
    for (const directive of ["default-src 'none'", "worker-src 'none'", "connect-src 'none'", "sandbox allow-scripts"]) {
        assert.ok(policy.includes(directive), directive);
    }
    assert.equal(document.headers["x-dns-prefetch-control"], "off");
    writeFileSync(css, "changed");
    const stylesheet = await request(artifact + "style/%E2%98%80%20%231.css?v=1");
    assert.equal(stylesheet.body.toString(), "body{color:red}");
    assert.equal(stylesheet.contentType, "text/css");
    const module = await request(artifact + "app.mjs", { type: "script" });
    assert.equal(module.contentType, "text/javascript");
    assert.equal(module.headers["access-control-allow-origin"], "*");
    for (const other of [artifact + "secret.css", artifact + "..%2fsecret.css", artifact + "%ZZ", viewer,
        "file://" + css, "https://artifact.invalid.evil/app.mjs", "http://artifact.invalid/app.mjs"]) {
        assert.equal(await request(other), "blocked", other);
    }
    for (const options of [{ method: "POST" }, { frame: main }, { frame: { parentFrame: () => child } }, { navigate: true }]) {
        assert.equal(await request(artifact + "app.mjs", options), "blocked");
    }
    assert.equal(await request(url, { navigate: true }), "blocked");
    assert.equal(await request(viewer, { frame: main, navigate: true }), "blocked");
});

test("Herdr link paths normalize harmless dot segments and repeated slashes for every selected file", { skip }, async t => {
    const { dir, file, preferences } = fixture(t);
    file("pass.html", "ok");
    file("pass.css", "body{}");
    file("sample.webm", "video");
    const html = browser(t);
    await openContent(html.context, { kind: "html", path: `${dir}/./pass.html`, assets: [`${dir}//.//pass.css`] });
    const url = /src="([^"]+)"/.exec(html.page.shell.body)[1];
    assert.equal((await html.request(url, { navigate: true })).body.toString(), "ok");
    assert.equal((await html.request(artifact + "pass.css")).body.toString(), "body{}");
    const video = browser(t);
    await openContent(video.context, { kind: "video", path: `${dir}//./sample.webm`, preferences: `${dir}/./audio.json` });
    await video.page.save({ frame: video.main }, { volume: 0.3, muted: true });
    assert.equal(JSON.parse(readFileSync(preferences)).volume, 0.3);
});

test("mixed home aliases share an asset root on Fedora Atomic", { skip }, async t => {
    const { dir, file } = fixture(t);
    const root = realpathSync.native(dir);
    if (!root.startsWith("/var/home/") || realpathSync.native("/home") !== "/var/home") {
        return t.skip("Requires TMPDIR under the system /home → /var/home alias");
    }
    file("pass.html", "ok");
    file("pass.js", "ok");
    const { context } = browser(t);
    await openContent(context, { kind: "html", path: `${root.slice(4)}/./pass.html`, assets: [`${root}/pass.js`] });
});

test("invalid selections fail before Chromium receives content", { skip }, async t => {
    const { dir, file, preferences } = fixture(t);
    const { context, page } = browser(t);
    mkdirSync(join(dir, "site"));
    const path = file("site/a.html", "ok");
    const outside = file("outside.js", "not selected");
    const huge = file("large.html", "x");
    truncateSync(huge, 8 * 1024 * 1024 + 1);
    const hugeVideo = file("large.mp4", "x");
    truncateSync(hugeVideo, 128 * 1024 * 1024 + 1);
    const folder = join(dir, "directory.html");
    mkdirSync(folder);
    for (const invalid of ["a.html", "/dev/x.html", "/sys/x.html", "/proc/self/env.html", folder, huge,
        `${dir}/site/../site/a.html`, `${dir}/linked//../site/a.html`,
        `${dir}/site/a.html/.`, "/.//proc/self/env.html", file("empty.html", "")]) {
        await assert.rejects(openContent(context, { kind: "html", path: invalid }), PreviewError);
    }
    for (const assets of [[outside], [path], Array(65).fill(path)]) {
        await assert.rejects(openContent(context, { kind: "html", path, assets }), PreviewError);
    }
    await assert.rejects(openContent(context, { kind: "video", path: hugeVideo, preferences }), PreviewError);
    assert.equal(page.shell, undefined);
});

test("reject links at the leaf and in parent folders", { skip }, async t => {
    const {dir, file} = fixture(t);
    const {context} = browser(t);
    mkdirSync(join(dir, "site"));
    const path = file("site/a.html", "ok");
    const outside = file("outside.js", "not selected");
    try {
        symlinkSync(path, join(dir, "link.html"));
    } catch (error) {
        if (error.code === "EPERM") return t.skip("Cannot create symlinks in this environment");
        throw error;
    }
    symlinkSync(join(dir, "site"), join(dir, "linked"));
    symlinkSync(outside, join(dir, "site", "asset.js"));
    for (const name of ["link.html", "linked/a.html"]) {
        await assert.rejects(openContent(context, {kind: "html", path: join(dir, name)}), PreviewError);
    }
    await assert.rejects(openContent(context, {kind: "html", path, assets: [join(dir, "site/asset.js")]}), PreviewError);
});

test("video ranges are bounded, seekable, and tied to the opened inode until close", { skip }, async t => {
    const { file, preferences } = fixture(t);
    const path = file("sample.mp4", "abcdefghij");
    const { context, page, main, request } = browser(t);
    await openContent(context, { kind: "video", path, preferences });
    assert.match(page.shell.body, /<video controls muted/);
    assert.doesNotMatch(page.shell.body, /autoplay|<iframe/);
    renameSync(file("replacement.mp4", "other file"), path);
    const url = page.audio.url;
    const media = range => request(url, { frame: main, range, type: "media" });
    assert.equal(await request(url, { type: "media" }), "blocked");
    assert.equal(await request(url, { frame: main, navigate: true }), "blocked");
    const whole = await media();
    assert.equal(whole.status, 200);
    assert.equal(whole.contentType, "video/mp4");
    assert.equal(whole.body.toString(), "abcdefghij");
    for (const [range, slice] of [["2-4", "cde"], ["7-", "hij"], ["-2", "ij"], ["8-20", "ij"]]) {
        const part = await media("bytes=" + range);
        assert.equal(part.status, 206);
        assert.equal(part.body.toString(), slice);
        const start = "abcdefghij".indexOf(slice);
        assert.equal(part.headers["content-range"], `bytes ${start}-${start + slice.length - 1}/10`);
    }
    for (const range of ["bytes=10-", "bytes=4-1", "bytes=0-1,4-6", "bytes=-0", "bytes=-", "bad"]) {
        const invalid = await media(range);
        assert.equal(invalid.status, 416);
        assert.equal(invalid.headers["content-range"], "bytes */10");
    }
    await page.close();
    assert.equal(await media("bytes=0-"), "blocked");
    const next = browser(t);
    const large = file("large.webm", "x");
    truncateSync(large, 5000000);
    await openContent(next.context, { kind: "video", path: large, preferences });
    const first = await next.request(next.page.audio.url, { frame: next.main, type: "media", range: "bytes=0-" });
    assert.equal(first.contentType, "video/webm");
    assert.equal(first.body.length, 2 * 1024 * 1024);
    assert.equal(first.headers["content-range"], "bytes 0-2097151/5000000");
});

test("audio defaults are quiet and only the trusted player can replace global settings", { skip }, async t => {
    const { file, dir, preferences } = fixture(t);
    const selection = { kind: "video", path: file("sample.webm", "video"), preferences };
    const { page, context, main, child } = browser(t);
    writeFileSync(preferences, '{"volume":2,"muted":false}');
    await openContent(context, selection);
    assert.equal(page.audio.volume, 0.25);
    assert.equal(page.audio.muted, true);
    const settings = { volume: 0.43, muted: false };
    await page.save({ frame: child }, settings);
    await page.save({ frame: main }, { volume: -1, muted: true });
    await page.save({ frame: main }, { volume: 0.9, muted: "false" });
    assert.equal(JSON.parse(readFileSync(preferences)).volume, 2);
    await page.save({ frame: main }, { ...settings, path: "/not-stored" });
    await page.close();
    assert.deepEqual(JSON.parse(readFileSync(preferences)), settings);
    assert.equal(statSync(preferences).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir).sort(), ["audio.json", "sample.webm"]);
    const next = browser(t);
    await openContent(next.context, selection);
    assert.equal(next.page.audio.volume, settings.volume);
    assert.equal(next.page.audio.muted, settings.muted);
    const unsupported = browser(t, false);
    await assert.rejects(openContent(unsupported.context, selection), error => error instanceof PreviewError && /codec/.test(error.message));
    assert.ok(unsupported.page.isClosed());
});
