import {Type, type TSchema} from "typebox";
import {Errors} from "typebox/value";

/** Diagnose invalid dream responses without forwarding model values or validator messages. */
export function schemaIssues(schema: TSchema, input: unknown): string[] {
    try {
        const issues = new Set<string>();
        collect(schema, input, "", issues);
        if (issues.size) return [...issues];
    } catch {
        // Diagnostics must not mask the original schema failure.
    }
    return ["/ invalid"];
}

function collect(schema: TSchema, input: unknown, prefix: string, issues: Set<string>): void {
    const visited = new Set<string>();
    for (const error of Errors(schema, input)) {
        if (issues.size >= 5) break;
        const target = locate(schema, input, prefix, error.instancePath);
        if (!target) continue;
        const {node, value, path} = target;
        // TypeBox emits errors from both edit alternatives. Diagnose the selected edit once.
        if (Type.IsUnion(node)) {
            if (visited.has(path)) continue;
            visited.add(path);
            if (!value || typeof value !== "object" || Array.isArray(value)) {
                issues.add(`${path || "/"} expected object`);
            } else if (!("kind" in value)) {
                issues.add(`${path}/kind required`);
            } else {
                const branch = node.anyOf.find(option => Type.IsObject(option)
                    && Type.IsLiteral(option.properties.kind) && option.properties.kind.const === value.kind);
                if (branch) collect(branch, value, path, issues);
                else issues.add(`${path}/kind const`);
            }
            continue;
        }
        const {keyword, params} = error;
        const at = path || "/";
        if (keyword === "required" && Type.IsObject(node)) {
            for (const key of params.requiredProperties) {
                if (issues.size >= 5) break;
                if (Object.hasOwn(node.properties, key)) issues.add(`${path}/${key} required`);
            }
        } else if (keyword === "type") {
            issues.add(`${at} expected ${params.type}`);
        } else if (keyword === "maxLength" || keyword === "minLength" || keyword === "maxItems" || keyword === "minItems") {
            const size = typeof value === "string" ? [...value].length : Array.isArray(value) ? value.length : undefined;
            issues.add(`${at} ${keyword} ${params.limit}${size === undefined ? "" : ` (got ${size})`}`);
        } else if (keyword === "minimum" || keyword === "maximum") {
            issues.add(`${at} ${keyword} ${params.limit}`);
        } else {
            issues.add(`${at} ${keyword}`);
        }
    }
}

// Only traverse declared dream fields and actual array indices. In particular, a false
// additionalProperties schema emits a separate error whose pointer includes the unknown key.
function locate(node: TSchema, value: unknown, path: string, pointer: string) {
    for (const key of pointer.split("/").slice(1)) {
        if (Type.IsUnion(node)) break;
        if (Type.IsObject(node) && Object.hasOwn(node.properties, key) && value && typeof value === "object") {
            node = node.properties[key];
            value = Reflect.get(value, key);
        } else if (Type.IsArray(node) && Array.isArray(value) && /^(0|[1-9]\d*)$/.test(key) && Number(key) < value.length) {
            node = node.items;
            value = value[Number(key)];
        } else {
            return;
        }
        path += `/${key}`;
    }
    return {node, value, path};
}
