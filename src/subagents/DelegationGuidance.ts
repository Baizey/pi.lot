import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";

export const SUBAGENT_SPAWN_TOOL = "subagent_spawn";

const GUIDANCE = [
    "Delegation is useful when independent work can run in parallel, needs a separate judgment, or would consume substantial context.",
    "A new child starts without your conversation. Give it the goal, relevant context and completion criteria.",
    "Use subagent_message for follow-ups that benefit from a child's existing context.",
].join(" ");

export function setDelegationGuidance(
    pi: Pick<ExtensionAPI, "getActiveTools">,
    sections: Record<string, string>,
): void {
    if (pi.getActiveTools().includes(SUBAGENT_SPAWN_TOOL)) sections.pilot_delegation = GUIDANCE;
    else delete sections.pilot_delegation;
}
