import path from "node:path";

// Pi's project and global resume pickers enumerate only direct JSONL files in each session directory.
export const CHILD_SESSION_DIRECTORY = ".pilot-subagents";

export function sessionFamilyDirectory(sessionFile: string): string {
    const directory = path.dirname(path.resolve(sessionFile));
    return path.basename(directory) === CHILD_SESSION_DIRECTORY ? path.dirname(directory) : directory;
}
