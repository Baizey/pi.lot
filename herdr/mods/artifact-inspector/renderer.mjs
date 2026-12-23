// Detached worker for a single inspector. The mod and this worker exchange only
// files in a private random directory. No listener or debugging port.
import { existsSync, readFileSync, renameSync, rmSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import { openContent, PreviewError } from "./content.mjs";

const folder = process.cwd();
if (!/^stream-[0-9a-f]{32}$/.test(basename(folder)) || basename(dirname(folder)) !== "artifact-inspector"
    || process.env.TMPDIR !== folder) throw new Error("Launch with browser.py");
const [library, executablePath, kind, path, ...assets] = process.argv.slice(2);
const preferences = join(dirname(folder), "sound.json");

// A fresh filename prevents Herdr's asynchronous image cache from displaying a
// stale frame. Publish only after the entire JPEG exists. Keep a short tail for
// in-flight native decodes and coalesce bursts without losing the last frame.
class Frames {
    number = 0;
    visible = false;
    last = 0;

    constructor(cdp) {
        this.cdp = cdp;
        cdp.on("Page.screencastFrame", event => {
            cdp.send("Page.screencastFrameAck", {sessionId: event.sessionId}).catch(() => {});
            if (!this.visible) return;
            this.pending = event.data;
            if (!this.timer) {
                this.timer = setTimeout(() => this.publish(), Math.max(0, 31 - (performance.now() - this.last)));
            }
        });
    }

    publish() {
        this.timer = null;
        this.last = performance.now();
        writeFileSync(`frame-${++this.number}.jpg`, Buffer.from(this.pending, "base64"));
        this.pending = null;
        if (this.number > 12) unlinkSync(`frame-${this.number - 12}.jpg`);
        preview.publish();
    }

    async show(visible) {
        if (this.visible === visible) return;
        this.visible = visible;
        if (visible) {
            await this.cdp.send("Page.setWebLifecycleState", {state: "active"});
            await this.cdp.send("Page.startScreencast", {format: "jpeg", quality: 90, everyNthFrame: 1});
        } else {
            clearTimeout(this.timer);
            this.timer = null;
            this.pending = null;
            await this.cdp.send("Page.stopScreencast");
            await this.cdp.send("Page.setWebLifecycleState", {state: "frozen"});
        }
    }
}

class Preview {
    index = 0;
    heartbeat = Date.now();
    viewport = {width: 640, height: 480};

    async run() {
        try {
            const { chromium } = createRequire(import.meta.url)(library);
            this.browser = await chromium.launch({
                executablePath, chromiumSandbox: true, headless: true, timeout: 10000,
                ignoreDefaultArgs: kind === "video" ? ["--mute-audio"] : [],
                args: ["--disable-background-networking", "--disable-crash-reporter", "--disable-extensions",
                    "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://127.0.0.1:0",
                    "--proxy-bypass-list=<-loopback>", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]
            });
            if (this.closing) return this.browser.close();
            const context = await this.browser.newContext({
                viewport: this.viewport, offline: true, acceptDownloads: false, serviceWorkers: "block"
            });
            context.setDefaultTimeout(8000);
            this.page = await openContent(context, {kind, path, assets, preferences});
            this.page.on("crash", () => this.fail());
            this.page.on("close", () => this.fail());
            await this.page.setViewportSize(this.viewport);
            this.frames = new Frames(await context.newCDPSession(this.page));
            if (!this.hidden) await this.frames.show(true);
        } catch (error) {
            this.fail(error);
        }
    }

    listen() {
        const check = () => {
            if (this.closing) return;
            if (existsSync("close") || Date.now() - this.heartbeat > 5000) return this.close();
            if (!this.reading && existsSync(`input-${this.index}`)) this.drain().catch(error => this.fail(error));
        };
        this.watcher = watch(folder, (_, name) => {
            if (name === "close" || name?.startsWith("input-")) check();
        });
        this.check = setInterval(check, 250);
        this.pulse = setInterval(() => this.publish(), 1000);
        this.publish();
        check();
    }

    publish() {
        if (this.closing) return;
        writeFileSync("next", JSON.stringify({frame: this.frames?.number ?? 0, time: Date.now(), error: this.error}));
        renameSync("next", "state");
    }

    async drain() {
        this.reading = true;
        while (!this.closing) {
            const name = `input-${this.index}`;
            if (!existsSync(name)) break;
            const events = JSON.parse(readFileSync(name, "utf8"));
            unlinkSync(name);
            this.index++;
            this.heartbeat = Date.now();
            if (!this.error) for (const event of events) await this.input(event);
        }
        this.reading = false;
    }

    async input([action, x, y, dx, dy]) {
        if (action === "visible") {
            this.hidden = !x;
            if (this.hidden && this.page) await this.page.evaluate(() => document.querySelector("video")?.pause());
            await this.frames?.show(x);
        } else if (action === "size") {
            const scale = Math.min(1, 1920 / x, 1200 / y, Math.sqrt(2_000_000 / (x * y)));
            this.viewport = {width: Math.max(1, Math.round(x * scale)), height: Math.max(1, Math.round(y * scale))};
            await this.page?.setViewportSize(this.viewport);
        } else if (this.frames?.visible) {
            const {mouse, keyboard} = this.page;
            if (action === "key") return keyboard.press(x);
            if (action === "text") return keyboard.insertText(x);
            const {width, height} = this.viewport;
            if (action !== "up") await mouse.move(x * width, y * height);
            if (action === "down") await mouse.down();
            if (action === "up") await mouse.up();
            if (action === "wheel") await mouse.wheel(dx, dy);
        }
    }

    fail(error) {
        if (this.closing || this.error) return;
        this.error = error instanceof PreviewError ? error.message : "Browser preview failed. Check Chromium and Playwright.";
        this.publish();
        void this.browser?.close().catch(() => {});
        setTimeout(() => this.close(), 5000);
    }

    async close() {
        if (this.closing) return;
        this.closing = true;
        this.watcher.close();
        clearInterval(this.check);
        clearInterval(this.pulse);
        const finish = () => {
            rmSync(folder, {recursive: true, force: true});
            process.exit(0);
        };
        setTimeout(finish, 2000);
        await this.browser?.close().catch(() => {});
        finish();
    }
}

const preview = new Preview();
preview.listen();
await preview.run();
