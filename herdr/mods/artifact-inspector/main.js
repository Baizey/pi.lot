import { View, div } from "gpui-kit";
import { Editor, EditorState, h_flex, v_flex } from "gpui-base";
import { checking, focused, nextCommand, notify, panes, pickFiles, run, theme } from "herdr";
import { BrowserSurface } from "./browser.js";
import { describe, format, localPath, pageAsset } from "./document.js";
import { discard, readDocument } from "./files.js";
import { MOD, takeRequest } from "./link.js";
import { PhotoViewport } from "./photo.js";
import { diagramView, markdownView, readerView } from "./reading.js";

/**
 * @typedef {import("gpui-kit").Context} Context
 * @typedef {import("./link.js").Target} Target
 * @typedef {import("./document.js").Document} Document
 * @typedef {import("./reading.js").Colors} Colors
 * @typedef {"preview" | "source" | "diagram"} Mode
 */
export default class Inspector extends View {
    version = 0;
    pinned = false;
    /** @type {Target | null} */
    pending = null;
    /** @type {Target | null} */
    target = null;
    /** @type {Document | null} */
    doc = null;
    /** @type {Mode} */
    mode = "preview";
    // Keep the native mode and its read-only document underneath a running page.
    /** @type {{surface: BrowserSurface, assets: string[]} | null} */
    live = null;

    /** @param {unknown} _ @param {Context} cx */
    init(_, cx) {
        if (checking()) {
            // Exercise eager native elements only. No live model, files, storage or tasks.
            this.target = { path: "/example.md" };
            this.present(describe("# Example\n![image](off)\n```mermaid\nflowchart TD\nA -->|Yes| B{Ready?}\n```", this.target), "preview");
            return;
        }
        this.tab = focused()?.tab;
        this.receive(cx);
        cx.spawn(async cx => {
            for (;;) {
                if (await nextCommand() === "inspect") {
                    this.receive(cx);
                    cx.notify();
                }
            }
        });
    }

    async close() {
        this.version++;
        this.tab = undefined;
        this.deadline?.cancel();
        this.editor?.release();
        await Promise.all([this.stopBrowser(), discard(this.doc)]);
    }

    render() {
        const t = /** @type {Colors} */ (theme());
        const doc = this.doc, target = this.target, pane = this.ownPane();
        const root = v_flex().id("inspector").size_full().min_h(0).min_w(0).overflow_hidden()
            .text_size(13).text_color(t.foreground).bg(t.background)
            .on_drop((event, cx) => { this.open(event.paths[0], cx); cx.notify(); });
        const bar = row(t).h(38).child(target ? title(target.path) : div().flex_1().font_semibold().child("Inspector"));
        if (pane || checking()) {
            bar.child(button(t, pane?.zoomed ? "Restore" : "Full width", () => this.zoom()).w(82).justify_center()
                .tooltip("Toggle native pane zoom in this tab"));
        }
        root.child(bar.child(button(t, "Open…", cx => this.pick(cx)).tooltip("Choose a local document, image or video")));
        if (!target) {
            return root.child(div().p(18).text_color(t.muted)
                .child("Drop a file, choose Open, or Ctrl-click a local Markdown, HTML or video path in this tab."));
        }
        root.child(this.controls(t, target));
        if (this.pending) {
            const next = this.pending;
            root.child(row(t).bg(t.selected).child("Pinned · Next:").child(title(next.path))
                .child(button(t, "Switch", cx => this.follow(next, cx))));
        }
        if (this.live) return root.child(this.live.surface.render());
        if (!doc || doc.error) return root.child(div().p(18).text_color(t.muted).child(doc?.error || "Reading…"));
        if (this.photo) return root.child(this.photo.render());
        if (this.mode === "source") {
            if (doc.location) {
                const { label, excerpt } = doc.location;
                const line = row(t).bg(t.selected).child(div().text_color(t.accent).child(label));
                if (excerpt) line.child(div().flex_1().min_w(0).truncate().child(excerpt));
                root.child(line);
            }
            root.child(Editor.new(this.editor).flex_1().min_h(0));
        } else if (this.mode === "diagram") root.child(diagramView(doc.chart, this.version, t));
        else if (doc.blocks) root.child(readerView(doc.blocks, this.version, t));
        else root.child(markdownView(doc.markdown, this.version));

        // The native checker does not interact with the tabs or run later callbacks.
        if (checking()) {
            root.child(Editor.new(this.editor).flex_1().min_h(0));
            root.child(diagramView(doc.chart, this.version, t));
            root.child(readerView([{ tag: "h1", text: "Reader" }], this.version, t));
        }
        const captions = {
            source: "Read only", diagram: "Flowchart subset",
            preview: doc.blocks ? "Text only · no page scripts or resources" : "Links & images off"
        };
        return root.child(div().flex_none().px(12).py(5).text_size(12).text_color(t.muted).truncate().child(doc.note || captions[this.mode]));
    }

    /** @param {Colors} t @param {Target} target */
    controls(t, target) {
        const controls = row(t).h_auto().py(4).flex_wrap().border_b(1).border_color(t.border);
        const photo = this.photo, live = this.live;
        if (photo) {
            controls.child(button(t, "Fit", () => photo.fit(), photo.fitted))
                .child(button(t, "1:1", () => photo.zoom(1)))
                .child(button(t, "−", () => photo.zoom(photo.scale / 1.25)))
                .child(div().w(54).text_center().child(`${Math.round(photo.scale * 100)}%`)
                    .tooltip(`${photo.photo.width} × ${photo.photo.height} · first frame`))
                .child(button(t, "+", () => photo.zoom(photo.scale * 1.25)));
        } else if (this.doc?.source) {
            if (this.doc.markdown || this.doc.blocks) {
                controls.child(button(t, this.doc.blocks ? "Reader" : "Preview",
                    () => this.showNative("preview"), !live && this.mode === "preview"));
            }
            if (this.doc.chart) controls.child(button(t, "Diagram", () => this.showNative("diagram"), this.mode === "diagram"));
            controls.child(button(t, "Source", () => this.showNative("source"), !live && this.mode === "source"));
        }
        const html = this.doc && format(target.path) === "html";
        if (html) {
            const version = this.version;
            controls.child(button(t, "Run page", cx => {
                if (version === this.version && live === this.live) this.startBrowser("html", live?.assets || [], cx);
            }, !!live).tooltip("Run this page’s scripts in Chromium. Only run pages you trust."));
            if (live) controls.child(button(t, "+ Assets…", cx => {
                if (live === this.live) this.pickAssets(cx);
            }).tooltip("Add selected styles, scripts, images, fonts or media under this page’s folder and restart."));
        }
        // Wrap the file actions together when the pane is narrow.
        return controls.child(h_flex().flex_none().ml_auto().gap(2)
            .child(button(t, "Reload", cx => this.load(target, cx, this.mode))
                .tooltip(live && html ? "Stop scripts and reload the native view" : "Reload this file"))
            .child(button(t, this.pinned ? "Unpin" : "Pin", () => {
                this.pinned = !this.pinned;
                this.pending = null;
            }, this.pinned).w(53).justify_center().tooltip(this.pinned ? "Follow future clicks; keep this file" : "Hold this file across link clicks")));
    }

    ownPane() {
        if (checking() || !this.tab || focused()?.tab !== this.tab) return null;
        const tab = panes().filter(p => p.tab === this.tab);
        const inspectors = tab.filter(p => p.mod === MOD);
        return tab.length > 1 && inspectors.length === 1 ? inspectors[0] : null;
    }

    zoom() {
        const pane = this.ownPane();
        if (pane) run("pane.zoom", { pane: pane.pane });
    }

    /** @param {Context} cx */
    receive(cx) {
        if (!this.tab || focused()?.tab !== this.tab) return;
        const next = takeRequest(this.tab);
        if (!next) return;
        if (this.pinned) this.pending = next;
        else this.follow(next, cx);
    }

    /** @param {Context} cx */
    pick(cx) {
        const version = this.version;
        cx.spawn(async cx => {
            try {
                const path = (await pickFiles({ prompt: "Inspect local file" }))?.[0];
                if (path && this.version === version) {
                    this.open(path, cx);
                    cx.notify();
                }
            } catch { notify({ title: "File picker unavailable", level: "warning" }); }
        });
    }

    /** @param {Context} cx */
    pickAssets(cx) {
        const live = this.live, page = this.target.path;
        cx.spawn(async cx => {
            let paths;
            try {
                paths = await pickFiles({ prompt: "Add assets and run page", multiple: true });
            } catch {
                if (live === this.live) notify({ title: "File picker unavailable", level: "warning" });
                return;
            }
            if (!paths?.length || live !== this.live) return;
            if (!paths.every(path => pageAsset(page, path))) {
                return notify({ title: "Choose supported assets under this page’s folder, excluding hidden paths", level: "warning" });
            }
            this.startBrowser("html", [...new Set([...live.assets, ...paths])], cx);
            cx.notify();
        });
    }

    /** @param {"html" | "video"} kind @param {string[]} assets @param {Context} cx */
    startBrowser(kind, assets, cx) {
        this.stopBrowser();
        const surface = new BrowserSurface(this.target.path, kind, assets, this.tab, cx);
        this.live = { surface, assets };
    }

    stopBrowser() {
        const live = this.live;
        this.live = null;
        return live?.surface.close();
    }

    /** @param {Mode} mode */
    showNative(mode) {
        this.stopBrowser();
        this.mode = mode;
    }

    /** @param {string} path @param {Context} cx */
    open(path, cx) {
        if (!localPath(path)) return notify({ title: "Choose a local file", level: "warning" });
        this.follow({ path }, cx);
    }

    /** @param {Target} target @param {Context} cx */
    follow(target, cx) {
        this.pinned = false;
        this.pending = null;
        this.load(target, cx, target.line ? "source" : "preview");
    }

    /** @param {Target} target @param {Context} cx @param {Mode} mode */
    load(target, cx, mode) {
        const version = ++this.version, previous = this.doc;
        this.showNative(mode);
        this.target = target;
        this.doc = null;
        this.photo = null;
        this.editor?.release();
        this.editor = null;
        this.deadline?.cancel();
        if (format(target.path) === "video") {
            cx.spawn(() => discard(previous));
            this.startBrowser("video", [], cx);
            return;
        }
        this.deadline = cx.timer.after(10000, cx => {
            if (this.version !== version) return;
            this.version++;
            this.doc = { error: "Read timed out. Choose a regular local file." };
            cx.notify();
        });
        cx.spawn(async cx => {
            await discard(previous);
            if (version !== this.version) return;
            const doc = await readDocument(target);
            if (version !== this.version) return discard(doc);
            this.deadline.cancel();
            try {
                this.present(doc, mode);
            } catch {
                this.editor?.release();
                this.editor = null;
                this.doc = { error: "The native viewer could not display this file." };
                await discard(doc);
            }
            cx.notify();
        });
    }

    /** @param {Document} doc @param {Mode} mode */
    present(doc, mode) {
        this.doc = doc;
        if (doc.photo) this.photo = new PhotoViewport(doc.photo);
        if (!doc.source) return;
        const t = theme();
        this.editor = EditorState.new({
            value: doc.source, language: format(this.target.path) === "markdown" ? "markdown" : "text",
            readonly: true, line_numbers: true, folding: false, soft_wrap: true,
            syntax: { heading: t.accent, strong: t.foreground, code: t.ansi2, quote: t.muted, list: t.accent, link: t.ansi4 }
        });
        if (doc.location?.range) this.editor.set_selected_range(doc.location.range);
        if (mode === "source" || (mode === "diagram" && doc.chart)) this.mode = mode;
        else if (doc.markdown || doc.blocks) this.mode = "preview";
        else this.mode = doc.chart ? "diagram" : "source";
    }
}

/** @param {Colors} t */
function row(t) {
    return h_flex().w_full().flex_none().min_w(0).items_center().gap(2).px(8).h(34).bg(t.surface);
}

/** @param {string} path */
function title(path) {
    return div().flex_1().min_w(0).truncate().font_semibold().tooltip(path).child(path.slice(path.lastIndexOf("/") + 1));
}

/** @param {Colors} t @param {string} label @param {(cx: Context) => void} action */
function button(t, label, action, active = false) {
    return h_flex().id(label).flex_none().h(26).px(7).items_center().cursor_pointer()
        .text_color(active ? t.accent : t.foreground).when(active, el => el.bg(t.selected))
        .hover(s => s.bg(t.hover)).on_click((_, cx) => { action(cx); cx.notify(); }).child(label);
}
