import {pageCharacters, WikiValidationError, type Page, type WikiCapacity} from "./MemoryStore.js";

/** A valid wiki title is not sufficient: the current draft must have read its inputs. */
export class DraftPageError extends WikiValidationError {
    constructor(readonly reason: "edit unread page" | "edit duplicate", title: string) {
        super(reason === "edit unread page" ? "unknown page" : "duplicate title", reason === "edit unread page"
            ? "Fetch the existing page before editing or merging: " + title
            : "Use " + title + " only once, including merges.");
    }
}

export function draftPageReader(fetched: Map<string, Page>) {
    const taken = new Set<string>();
    return (title: string) => {
        const page = fetched.get(title);
        if (!page) throw new DraftPageError("edit unread page", title);
        if (taken.has(title)) throw new DraftPageError("edit duplicate", title);
        taken.add(title);
        return page;
    };
}

/** Carry only referenced originals into the next prompt. Anything else must be fetched again. */
export function retainDraftPages(fetched: Map<string, Page>, titles: string[]) {
    const referenced = new Set(titles);
    for (const title of fetched.keys()) if (!referenced.has(title)) fetched.delete(title);
    return [...fetched.values()].map(({title, content}) => ({title, content}));
}

/** Only staged proposals have a projection. All originals and merged inputs have been fetched. */
export function characterDelta(before: WikiCapacity, after: WikiCapacity, byEdit: number[]) {
    const total = after.characters.used - before.characters.used;
    return {byEdit, linkRewrites: total - byEdit.reduce((sum, delta) => sum + delta, 0)};
}

export function pageDelta(fetched: Map<string, Page>, original: string | undefined,
    edit: {title: string; content: string; merge?: string[]}) {
    let delta = pageCharacters(edit);
    if (original) delta -= pageCharacters(fetched.get(original)!);
    for (const title of edit.merge ?? []) delta -= pageCharacters(fetched.get(title)!);
    return delta;
}
