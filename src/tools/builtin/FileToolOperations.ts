import {constants} from "node:fs";
import {access, lstat, mkdir, readFile, writeFile} from "node:fs/promises";
import {dirname} from "node:path";
import {
    detectSupportedImageMimeTypeFromFile,
    type EditOperations,
    type ReadOperations,
    type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import type {PolicyRuntime} from "../../policy/PolicyRuntime.js";
import {PolicyAccessType, PolicyResponse} from "../../policy/types.js";

/** One invocation. Pi owns path spelling, candidate order and the file mutation queues. */
export class FileToolOperations {
    constructor(
        private readonly policy: PolicyRuntime,
        private readonly agent: string,
        private readonly toolCallId: string,
        private readonly signal: AbortSignal | undefined,
    ) {}

    read(): ReadOperations {
        return {
            access: async path => {
                await this.authorize(path, PolicyAccessType.FS_READ, "read", `read ${path}`, "Read file contents");
                await checkExisting(path, constants.R_OK);
            },
            detectImageMimeType: path => {
                this.signal?.throwIfAborted();
                return detectSupportedImageMimeTypeFromFile(path);
            },
            readFile: path => {
                this.signal?.throwIfAborted();
                return readFile(path);
            },
        };
    }

    edit(replacements: number): EditOperations {
        return {
            access: async path => {
                await this.authorize(path, PolicyAccessType.FS_WRITE, "edit",
                    `edit ${path} (${replacements} replacements)`, "Apply exact text replacements");
                await checkExisting(path, constants.R_OK | constants.W_OK);
            },
            readFile: path => readFile(path),
            writeFile: (path, content) => writeFile(path, content),
        };
    }

    write(): WriteOperations {
        return {
            // Pi calls mkdir first with only the parent. Defer it until we can approve the full target.
            async mkdir() {},
            writeFile: async (path, content) => {
                await this.authorize(path, PolicyAccessType.FS_WRITE, "write",
                    `write ${path} (${Buffer.byteLength(content, "utf8")} bytes)`, "Create or replace a file");
                await mkdir(dirname(path), {recursive: true});
                this.signal?.throwIfAborted();
                await writeFile(path, content);
            },
        };
    }

    private async authorize(path: string, accessType: PolicyAccessType, toolName: string, command: string, purpose: string) {
        const result = await this.policy.once(this.agent, path, accessType, this.signal, {
            toolCallId: this.toolCallId, toolName, command, purpose,
        }).catch((error: unknown) => {
            // Pi interprets ENOENT from access as permission to try a different spelling.
            if (isMissing(error)) throw new Error(error.message, {cause: error});
            throw error;
        });
        if (result.matchedStatus === PolicyResponse.DENIED) throw new Error(result.toDenyMessage());
        this.signal?.throwIfAborted();
    }
}

async function checkExisting(path: string, mode: number): Promise<void> {
    try {
        await access(path, mode);
    } catch (error) {
        if (!isMissing(error)) throw error;
        // Only a missing entry may ask Pi to try another spelling. A dangling symlink already owns this name.
        await lstat(path);
        throw new Error(error.message, {cause: error});
    }
}

function isMissing(error: unknown): error is Error {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
}
