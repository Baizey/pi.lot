import os from "node:os";
import path from "node:path";

export function memoryDirectory(): string {
    return path.join(os.homedir(), ".pilot", "memory");
}
