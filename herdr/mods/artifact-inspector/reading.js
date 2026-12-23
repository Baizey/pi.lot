import { PathBuilder, div } from "gpui-kit";
import { TextView, v_flex } from "gpui-base";
import { notify } from "herdr";
import { BOX_HEIGHT, BOX_WIDTH } from "./flowchart.js";

/** @typedef {Record<string, import("gpui-kit").Color>} Colors */

/** @param {string} source @param {number} version */
export function markdownView(source, version) {
    return v_flex().flex_1().min_h(0).p(14).child(
        TextView.markdown(`markdown-${version}`, source)
            .raw_html(false).on_link_click(() => notify({ title: "Links are disabled in this preview" }))
            .selectable(true).scrollable(true).flex_1().min_h(0).text_size(15)
    );
}

/** @param {import("./document.js").Block[]} blocks @param {number} version @param {Colors} t */
export function readerView(blocks, version, t) {
    // These are always native text children, never HTML or Markdown inputs.
    return v_flex().id(`reader-${version}`).flex_1().min_h(0).overflow_y_scrollbar().p(18).gap(10)
        .children(blocks.map(({ tag, text }) => {
            const row = div().w_full().flex_none().text_size(15);
            if (/^h[1-6]$/.test(tag)) row.pt(6).font_semibold().text_size(tag === "h1" ? 23 : 18);
            if (tag === "blockquote" || tag === "pre") row.pl(10).border_l(2).border_color(t.accent).text_color(t.muted);
            return row.child(tag === "li" ? `•  ${text}` : text);
        }));
}

/** @param {import("./flowchart.js").Chart} chart @param {number} version @param {Colors} t */
export function diagramView(chart, version, t) {
    const stage = div().relative().flex_none().w(chart.width).h(chart.height);
    for (const { from, to, label } of chart.edges) {
        const x = from.x + BOX_WIDTH * (chart.horizontal ? 1 : 0.5);
        const y = from.y + BOX_HEIGHT * (chart.horizontal ? 0.5 : 1);
        const endX = to.x + (chart.horizontal ? 0 : BOX_WIDTH / 2);
        const endY = to.y + (chart.horizontal ? BOX_HEIGHT / 2 : 0);
        const angle = Math.atan2(endY - y, endX - x);
        const arrow = PathBuilder.stroke(1.5).move_to(x, y).line_to(endX, endY);
        for (const a of [angle - 0.45, angle + 0.45]) {
            arrow.move_to(endX, endY).line_to(endX - 9 * Math.cos(a), endY - 9 * Math.sin(a));
        }
        stage.child(window.paint_path(arrow.build(), t.muted).absolute().left(0).top(0).size_full());
        if (label) {
            stage.child(div().absolute().left((x + endX) / 2 - 35).top((y + endY) / 2 - 10)
                .w(70).h(20).text_center().truncate().tooltip(label).bg(t.background).text_color(t.accent).child(label));
        }
    }
    for (const node of chart.nodes) {
        stage.child(div().absolute().left(node.x).top(node.y).w(BOX_WIDTH).h(BOX_HEIGHT).px(8).py(9)
            .bg(node.decision ? t.selected : t.surface).border_1().border_color(node.decision ? t.accent : t.input)
            .text_center().truncate().font_semibold().tooltip(node.label).child(node.label));
    }
    return div().id(`chart-${version}`).flex_1().min_h(0).min_w(0).overflow_scrollbar().child(stage);
}
