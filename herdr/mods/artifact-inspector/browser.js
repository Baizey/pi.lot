import { div, image } from "gpui-kit";
import { appHome, exec, focused, panes, readTextFile, settings, window as desktop, writeTextFile } from "herdr";
import { MOD } from "./link.js";
import { frameFile } from "./assets.js";

/** @typedef {import("gpui-kit").Context} Context */
const keys = new Map(Object.entries({
    enter: "Enter", space: "Space", tab: "Tab", backspace: "Backspace", delete: "Delete", escape: "Escape",
    left: "ArrowLeft", right: "ArrowRight", up: "ArrowUp", down: "ArrowDown", home: "Home", end: "End",
    pageup: "PageUp", pagedown: "PageDown"
}));

// One lifetime per explicit open. Never share a browser or its input across tabs.
export class BrowserSurface {
    index = 0;
    frame = 0;
    lastInput = 0;
    busy = false;
    closed = false;
    visible = true;
    queue = [];

    /** @param {string} path @param {string} kind @param {string[]} assets @param {string} tab @param {Context} cx */
    constructor(path, kind, assets, tab, cx) {
        this.tab = tab;
        this.handle = cx.focus_handle();
        cx.spawn(async cx => {
            try {
                const home = appHome();
                const result = await exec("/usr/bin/python3", [
                    "-I", "-B", home + "/mods/" + MOD + "/browser.py", home, kind, path, ...assets
                ], {timeout: 5000});
                const data = JSON.parse(result.stdout);
                if (typeof data.error === "string") return this.fail(data.error, cx);
                if (result.code !== 0 || typeof data.session !== "string" || !/^[0-9a-f]{32}$/.test(data.session)) throw new Error();
                this.session = "stream-" + data.session;
                this.root = home + "/data/" + MOD + "/browser/" + this.session + "/";
                if (this.closed) return this.stop();
                this.started = Date.now();
                this.timer = cx.timer.every(20, c => this.tick(c));
                this.tick(cx);
                cx.notify();
            } catch {
                this.fail("Cannot start browser preview. Check the inspector installation.", cx);
            }
        });
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.timer?.cancel();
        this.handle.release();
        return this.stop();
    }

    async stop() {
        // If a task is cancelled on quit, the renderer also expires without input.
        if (this.root) await writeTextFile(this.root + "close", "", null).catch(() => {});
    }

    fail(message, cx) {
        if (this.closed) return;
        this.error = message;
        this.close();
        cx.notify();
    }

    tick(cx) {
        if (this.closed || this.busy) return;
        const now = Date.now();
        if (this.queue.length || now >= (this.checkVisibility ?? 0)) {
            this.checkVisibility = now + 250;
            const visible = desktop()?.visible && focused()?.tab === this.tab &&
                !panes().some(p => p.tab === this.tab && p.zoomed && p.mod !== MOD);
            if (!!visible !== this.visible) {
                this.visible = !!visible;
                if (!this.visible) this.queue.length = 0;
                else if (!this.frame) this.started = now;
                this.queue.unshift(["visible", this.visible]);
            }
        }
        const input = this.queue.length > 0 || now - this.lastInput >= 1000;
        if (!input && now < this.nextRead) return;
        this.busy = true;
        cx.spawn(async cx => {
            try {
                if (input) {
                    this.lastInput = now;
                    if (this.queue.length) this.activeUntil = now + 400;
                    await writeTextFile(this.root + "input-" + this.index++, JSON.stringify(this.queue.splice(0)), null);
                    if (this.closed) return;
                }
                const raw = await readTextFile(this.root + "state");
                if (this.closed) return;
                const state = raw && JSON.parse(raw);
                if (state?.error) return this.fail(state.error, cx);
                if (now - (state?.time ?? this.started) > 6000 || (this.visible && !state?.frame && now - this.started > 16000)) {
                    return this.fail("Browser preview timed out. Reload to retry.", cx);
                }
                if (Number.isSafeInteger(state?.frame) && state.frame > this.frame && this.visible) {
                    this.frame = state.frame;
                    this.activeUntil = now + 400;
                    cx.notify();
                }
                this.nextRead = now + (!this.visible ? 500 : now < this.activeUntil ? 0 : 160);
            } catch {
                this.fail("Browser preview disconnected. Reload to retry.", cx);
            } finally {
                this.busy = false;
            }
        });
    }

    send(event, cx) {
        if (this.closed) return;
        if (event[0] !== "size" && !this.frame) return;
        if (event[0] === "move" && this.queue.at(-1)?.[0] === "move") this.queue.pop();
        if (this.queue.length >= 128) return this.fail("Browser preview stopped responding.", cx);
        this.queue.push(event);
        if (this.root) this.tick(cx);
    }

    key(e, cx) {
        const {control, alt, platform, shift} = e.modifiers;
        if (control || alt || platform) return;
        const key = keys.get(e.key);
        if (key) this.send(["key", (shift ? "Shift+" : "") + key], cx);
        else if (e.key_char || e.key.length === 1) this.send(["text", e.key_char || e.key], cx);
        else return;
        cx.stop_propagation();
    }

    render() {
        if (this.error) return div().p(16).child(this.error);
        const position = e => [e.local_position.x / e.bounds.width, e.local_position.y / e.bounds.height];
        const root = div().id(this.session ?? "browser").w_full().flex_1().min_h(0).relative().overflow_hidden()
            .track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
            .on_size_change((size, cx) => {
                const zoom = Number(settings().zoom) || 1;
                if (size.width && size.height) this.send(["size", Math.ceil(size.width / zoom), Math.ceil(size.height / zoom)], cx);
            })
            .on_mouse_down("left", (e, cx) => {
                if (!e.bounds || !e.local_position) return;
                this.handle.focus();
                this.dragging = true;
                this.send(["down", ...position(e)], cx);
                cx.stop_propagation();
            })
            .on_window_mouse_up("left", (_, cx) => {
                if (this.dragging) this.send(["up"], cx);
                this.dragging = false;
            })
            .on_mouse_move((e, cx) => {
                if (this.dragging && e.pressed_button !== "left") {
                    this.dragging = false;
                    this.send(["up"], cx);
                }
                this.send(["move", ...position(e)], cx);
            })
            .on_scroll_wheel((e, cx) => {
                if (!e.bounds || !e.local_position) return;
                this.send(["wheel", ...position(e), -e.delta.x, -e.delta.y], cx);
                cx.stop_propagation();
            });
        if (!this.frame) return root.child(div().p(16).child("Opening preview…"));
        // Retain a short trail while GPUI decodes the next frame asynchronously.
        for (let n = Math.max(1, this.frame - 2); n <= this.frame; n++) {
            root.child(image("mods/" + this.session + "/" + frameFile(n)).absolute().left(0).top(0).size_full());
        }
        return root;
    }
}
