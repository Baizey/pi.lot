import os from "node:os";
import path from "node:path";
import {JsonFile} from "../storage/JsonFile.js";
import {isPolicyReason, MAX_POLICY_REASON_LENGTH} from "./PolicyGuidance.js";

export type PolicySlip = {name: string; text: string};
const MAX_SLIPS = 64;
const MAX_CATALOG_BYTES = 512 * 1024;

export class PolicySlips {
    private readonly file: JsonFile<readonly PolicySlip[]>;

    constructor(directory = path.join(os.homedir(), ".pilot")) {
        this.file = new JsonFile(path.join(directory, "policy-slips.json"), "policy-slips.json",
            parseSlips, () => [], {maxBytes: MAX_CATALOG_BYTES});
    }

    list(): readonly PolicySlip[] {
        return this.file.load();
    }

    save(expected: readonly PolicySlip[], replacement: readonly PolicySlip[]): void {
        this.file.save(parseSlips(replacement), expected);
    }
}

export function validateSlipName(name: unknown, existing: readonly PolicySlip[]): asserts name is string {
    if (typeof name !== "string" || name !== name.trim() || !/^[ -~]{1,48}$/.test(name)) {
        throw new Error("Use a slip name of 1–48 printable ASCII characters.");
    }
    if (existing.some(slip => slip.name.toLowerCase() === name.toLowerCase())) {
        throw new Error("A policy slip with that name already exists.");
    }
}

function parseSlips(value: unknown): PolicySlip[] {
    if (!Array.isArray(value) || value.length > MAX_SLIPS) throw new Error(`Save at most ${MAX_SLIPS} policy slips.`);
    const slips: PolicySlip[] = [];
    for (const entry of value) {
        if (!entry || typeof entry !== "object" || Object.keys(entry).length !== 2 || !("name" in entry) || !("text" in entry)) {
            throw new Error("Each policy slip must contain only a name and text.");
        }
        const {name, text} = entry;
        validateSlipName(name, slips);
        if (!isPolicyReason(text)) {
            throw new Error(`Use nonempty plain text up to ${MAX_POLICY_REASON_LENGTH} characters without terminal controls.`);
        }
        slips.push({name, text});
    }
    return slips;
}
