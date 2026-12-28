import os from "node:os";
import path from "node:path";
import {JsonFile} from "../storage/JsonFile.js";
import {isPersonaId, MAX_PERSONA_CATALOG_BYTES, parsePersonaCatalog, type PersonaCatalog} from "./PersonaCatalog.js";

function catalogFile(directory: string): JsonFile<PersonaCatalog> {
    return new JsonFile<PersonaCatalog>(path.join(directory, "personas.json"), "persona library",
        parsePersonaCatalog, () => ({personas: []}), {maxBytes: MAX_PERSONA_CATALOG_BYTES});
}

export function withPersonaCatalogLock<T>(directory: string, operation: () => T): T {
    return catalogFile(directory).withLock(operation);
}

export class PersonaStore {
    private readonly library: JsonFile<PersonaCatalog>;
    private readonly selection: JsonFile<{id: string | null}>;

    constructor(directory = path.join(os.homedir(), ".pilot")) {
        this.library = catalogFile(directory);
        this.selection = new JsonFile(path.join(directory, "persona-default.json"), "persona default", parseDefault,
            () => ({id: null}), {maxBytes: 1024});
    }

    catalog(): PersonaCatalog {
        return this.library.load();
    }

    saveCatalog(expected: PersonaCatalog, replacement: PersonaCatalog): void {
        const next = parsePersonaCatalog(replacement);
        next.personas.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        this.library.save(next, expected);
    }

    defaultId(): string | null {
        return this.selection.load().id;
    }

    saveDefault(id: string | null): void {
        this.selection.save(parseDefault({id}));
    }
}

function parseDefault(value: unknown): {id: string | null} {
    if (typeof value !== "object" || !value || Object.keys(value).length !== 1 || !("id" in value)
        || (value.id !== null && !isPersonaId(value.id))) throw new Error("Invalid saved persona default.");
    return {id: value.id};
}
