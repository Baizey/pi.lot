import type {ThemeColor} from "../Color.js";
import type {ToolDisplayMode} from "./ToolDisplayMode.js";

export enum ToolArgumentLayout {
    INLINE = "inline",
    BLOCK = "block",
}

export enum ToolArgumentPlacement {
    BODY = "body",
    TITLE_PRIMARY = "title-primary",
    TITLE_SECONDARY = "title-secondary",
}

export enum ToolTextDirection {
    HEAD = "head",
    TAIL = "tail",
}

export type ToolArgumentPresentation<TArgs extends object> = {
    key: Extract<keyof TArgs, string>;
    label?: string;
    layout?: ToolArgumentLayout;
    placement?: ToolArgumentPlacement;
    consumedBy?: Extract<keyof TArgs, string>;
    color?: ThemeColor;
    direction?: ToolTextDirection;
    /** Override direction only in Preview, preserving Full-view safety boundaries. */
    previewDirection?: ToolTextDirection;
    previewLines?: number;
    /** Wrap content before applying preview and full-view row limits. */
    wrap?: boolean;
    maxCharacters?: number;
    maxFullLines?: number;
    format?: (value: unknown, args: Partial<TArgs>) => string;
};

export type ToolResultPresentation = {
    /** Show a completed answer like thinking, even in Compact. Undefined keeps ordinary tool rendering. */
    inlineAnswer?: (text: string, mode: ToolDisplayMode) => string | undefined;
    direction?: ToolTextDirection;
    color?: ThemeColor | ((line: string) => ThemeColor);
    previewLines?: number;
    /** Wrap content before applying preview and full-view row limits. */
    wrap?: boolean;
    maxCharacters?: number;
    maxFullLines?: number;
};

export type ToolPresentationSpec<TArgs extends object> = {
    toolName: string;
    arguments: readonly ToolArgumentPresentation<TArgs>[];
    result?: ToolResultPresentation;
    maxCallLines?: number;
};

export type ToolResultLike = {
    content?: ReadonlyArray<{
        type: string;
        text?: string;
    }>;
};
