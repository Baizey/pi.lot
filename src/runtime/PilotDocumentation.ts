import {fileURLToPath} from "node:url";

export class PilotDocumentation {
    readonly directory = fileURLToPath(new URL("../../docs", import.meta.url));

    routingPrompt(): string {
        return [
            `pi.lot documentation in ${this.directory} (index: README.md).`,
            "References: installation.md, policy.md (permissions and audit logs), security.md (trust boundaries), subagents.md, web-search.md, server.md (archive and configuration sync).",
            "Bash has per-call localhost. The host loopback gateway is 10.0.2.2. Read harness.md before probing host services, ADB/emulators, or connectivity failures.",
        ].join("\n");
    }
}
