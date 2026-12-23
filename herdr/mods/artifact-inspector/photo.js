import { div, image } from "gpui-kit";
import { settings } from "herdr";

// Pan is the displacement of the image centre from the viewport centre in
// layout pixels. Pointer events, unlike layout, include the app's zoom.
export class PhotoViewport {
    width = 0;
    height = 0;
    x = 0;
    y = 0;
    scale = 1;
    fitted = true;
    /** @type {{position: import("gpui-kit").Point, x: number, y: number} | null} */
    drag = null;

    /** @param {import("./document.js").Photo} photo */
    constructor(photo) {
        this.photo = photo;
    }

    fit() {
        this.fitted = true;
        this.x = this.y = 0;
        if (this.width && this.height) {
            this.scale = Math.min(this.width / this.photo.width, this.height / this.photo.height);
        }
    }

    /** @param {number} scale @param {import("gpui-kit").Point} [pointer] */
    zoom(scale, pointer) {
        // Tiny images can already exceed 32× when fitted. Do not make a
        // zoom-in gesture shrink one back down to the normal manual limit.
        const fit = Math.min(this.width / this.photo.width, this.height / this.photo.height);
        const next = Math.max(0.01, Math.min(Math.max(32, fit), scale));
        const ratio = next / this.scale;
        const z = Number(settings().zoom);
        const dx = pointer ? pointer.x / z - this.width / 2 : 0;
        const dy = pointer ? pointer.y / z - this.height / 2 : 0;
        this.fitted = false;
        this.scale = next;
        this.pan(dx + (this.x - dx) * ratio, dy + (this.y - dy) * ratio);
    }

    render() {
        const width = this.photo.width * this.scale, height = this.photo.height * this.scale;
        return div().id(this.photo.asset).relative().w_full().flex_1().min_h(0).overflow_hidden().cursor_grab()
            .on_size_change((size, cx) => {
                const z = Number(settings().zoom);
                this.width = size.width / z;
                this.height = size.height / z;
                if (this.fitted) this.fit();
                else this.pan(this.x, this.y);
                cx.notify();
            })
            .on_scroll_wheel((e, cx) => {
                this.zoom(this.scale * Math.exp(Math.max(-0.5, Math.min(0.5, e.delta.y / 180))), e.local_position);
                cx.stop_propagation();
                cx.notify();
            })
            .on_pinch((e, cx) => {
                this.zoom(this.scale * (1 + e.delta), e.local_position);
                cx.notify();
            })
            .on_mouse_down("left", (e, cx) => {
                if (e.click_count === 2) {
                    if (this.fitted) this.zoom(1, e.local_position);
                    else this.fit();
                    cx.notify();
                } else {
                    this.drag = { position: e.position, x: this.x, y: this.y };
                }
            })
            .on_window_mouse_move((e, cx) => {
                if (!this.drag) return;
                if (e.pressed_button !== "left") { this.drag = null; return; }
                const z = Number(settings().zoom);
                this.pan(this.drag.x + (e.position.x - this.drag.position.x) / z,
                    this.drag.y + (e.position.y - this.drag.position.y) / z);
                cx.notify();
            })
            .on_window_mouse_up("left", () => { this.drag = null; })
            .child(image(this.photo.asset).absolute().w(width).h(height)
                .left((this.width - width) / 2 + this.x).top((this.height - height) / 2 + this.y));
    }

    /** @param {number} x @param {number} y */
    pan(x, y) {
        const mx = Math.max(0, (this.photo.width * this.scale - this.width) / 2);
        const my = Math.max(0, (this.photo.height * this.scale - this.height) / 2);
        this.x = Math.min(mx, Math.max(-mx, x));
        this.y = Math.min(my, Math.max(-my, y));
    }
}
