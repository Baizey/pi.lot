import type {ExtensionAPI} from "@earendil-works/pi-coding-agent";

export const SUBAGENT_SPAWN_TOOL = "subagent_spawn";

const GUIDANCE = [
    `When ${SUBAGENT_SPAWN_TOOL} is available, delegate only independent work that saves time or needs an independent check. Do trivial or tightly coupled work yourself. Prefer deterministic tools for exact transformations. Reuse a suitable worker with the relevant context.`,
    "Choose the lowest suitable reasoning_skill:",
    "- min: Apply a complete rule to supplied material when a direct tool is impractical and the output is cheap to check.",
    "- low: Find bounded evidence or generate candidates whose correctness and coverage can be checked independently.",
    "- mid: Implement, debug, or design a verification check that needs judgment and has a clear way to validate the result.",
    "- high: Diagnose ambiguous cross-component behavior or review competing invariants a quick check cannot settle.",
    "- max: Investigate a specific hard blocker after credible evidence-led attempts failed. Supply the repro, evidence, and failed hypotheses.",
    "Set reasoning_amount separately. Give each worker a deliverable, scope, acceptance check, and stop condition. Fix obvious misses locally. Escalate substantive failures with the failed criteria, not the same prompt.",
].join("\n");

export function activeDelegationGuidance(pi: Pick<ExtensionAPI, "getActiveTools">): string | undefined {
    return pi.getActiveTools().includes(SUBAGENT_SPAWN_TOOL) ? GUIDANCE : undefined;
}

export function setDelegationGuidance(
    pi: Pick<ExtensionAPI, "getActiveTools">,
    sections: Record<string, string>,
): void {
    const guidance = activeDelegationGuidance(pi);
    if (guidance) sections.pilot_delegation = guidance;
    else delete sections.pilot_delegation;
}
