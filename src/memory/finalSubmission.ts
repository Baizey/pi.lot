import {contentText, type AssistantMessage} from "@earendil-works/pi-ai";

export function finalSubmission(content: AssistantMessage["content"]): string {
    let final: string | undefined;
    let ambiguous = false;
    let commentary = false;
    for (const block of content) {
        if (block.type !== "text") continue;
        const phase = responsePhase(block.textSignature);
        if (phase === "commentary") {
            commentary = true;
            continue;
        }
        if (phase === "final_answer" && final === undefined) final = block.text;
        else ambiguous = true;
    }
    if (final === undefined) {
        if (commentary) throw new Error("Missing final memory submission");
        return contentText(content);
    }
    if (ambiguous) throw new Error("Ambiguous memory submission");
    return final;
}

// Pi 1.10 OpenAI Responses TextSignatureV1. Other signatures are opaque.
function responsePhase(signature?: string): unknown {
    if (!signature?.startsWith("{")) return;
    try {
        const value = JSON.parse(signature);
        if (value.v === 1 && typeof value.id === "string" && value.id) return value.phase;
    } catch {
        return undefined;
    }
}
