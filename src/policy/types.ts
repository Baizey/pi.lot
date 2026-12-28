// noinspection JSUnusedGlobalSymbols

export type PolicyStatus = {
    accessType: PolicyAccessType;
    lifetime: PolicyLifetime;
    status: PolicyResponse;
    reason: string;
};


export type Policy = {
    pattern: string;
    info: Partial<Record<PolicyAccessType, PolicyStatus>>;
};

export type PolicyDeleteRequest = {
    uri: string;
    accessTypes: PolicyAccessType[];
};

export enum PolicyAccessType {
    // File system
    FS_READ = "FS_READ",
    FS_WRITE = "FS_WRITE",
    FS_MMAP = "FS_MMAP",

    // HTTP and HTTPS
    HTTP_ACCESS = "HTTP",
    HTTP_GET = "GET",
    HTTP_POST = "POST",
    HTTP_PUT = "PUT",
    HTTP_DELETE = "DELETE",
    HTTP_PATCH = "PATCH",
    HTTP_HEAD = "HEAD",
    HTTP_OPTIONS = "OPTIONS",

    // Real-time / RPC
    WEBSOCKET_ACCESS = "WEBSOCKET",
    GRPC_ACCESS = "GRPC",

    // Remote access
    SSH_ACCESS = "SSH",
    ADB_ACCESS = "ADB",

    // Generic transport
    TCP_ACCESS = "TCP",
    UDP_ACCESS = "UDP",

    // Network services
    DNS_ACCESS = "DNS",

    // Application channels
    POSTGRES_ACCESS = "POSTGRES",
    MYSQL_ACCESS = "MYSQL",
    REDIS_ACCESS = "REDIS",
    MONGODB_ACCESS = "MONGODB",
    MQTT_ACCESS = "MQTT",
    AMQP_ACCESS = "AMQP",
    KAFKA_ACCESS = "KAFKA",
    NATS_ACCESS = "NATS",
    FTP_ACCESS = "FTP",
    SMB_ACCESS = "SMB",
    NFS_ACCESS = "NFS",
    LDAP_ACCESS = "LDAP",

    // Email
    SMTP_ACCESS = "SMTP",
    IMAP_ACCESS = "IMAP",
    POP3_ACCESS = "POP3",
}

export function httpMethodAccessType(method: string): PolicyAccessType {
    switch (method.toUpperCase()) {
        case "GET":
            return PolicyAccessType.HTTP_GET;
        case "POST":
            return PolicyAccessType.HTTP_POST;
        case "PUT":
            return PolicyAccessType.HTTP_PUT;
        case "DELETE":
            return PolicyAccessType.HTTP_DELETE;
        case "PATCH":
            return PolicyAccessType.HTTP_PATCH;
        case "HEAD":
            return PolicyAccessType.HTTP_HEAD;
        case "OPTIONS":
            return PolicyAccessType.HTTP_OPTIONS;
        default:
            return PolicyAccessType.HTTP_ACCESS;
    }
}

export enum PolicyFallbackResponse {
    allow = "allow",
    deny = "deny",
    ask_user = "ask_user",
    ask_llm = "ask_llm",
}

export enum PolicyArea {
    fs_read = "fs_read",
    fs_write = "fs_write",
    fs_mmap_paths = "fs_mmap_paths",
    web_read = "web_read",
    web_write = "web_write",
    web_tcp = "web_tcp",
    web_dns = "web_dns",
    web_udp = "web_udp",
    web_ssh = "web_ssh",
    web_websocket = "web_websocket",
    web_grpc = "web_grpc",
    web_smtp = "web_smtp",
    web_adb = "web_adb",
    web_postgres = "web_postgres",
    web_mysql = "web_mysql",
    web_redis = "web_redis",
    web_mongodb = "web_mongodb",
    web_mqtt = "web_mqtt",
    web_amqp = "web_amqp",
    web_kafka = "web_kafka",
    web_nats = "web_nats",
    web_ftp = "web_ftp",
    web_smb = "web_smb",
    web_nfs = "web_nfs",
    web_ldap = "web_ldap",
    web_imap = "web_imap",
    web_pop3 = "web_pop3",
}

export const POLICY_AREAS: readonly PolicyArea[] = Object.freeze(Object.values(PolicyArea));

const POLICY_AREA_ACCESS_TYPES: Readonly<Record<PolicyArea, readonly PolicyAccessType[]>> = Object.freeze({
    [PolicyArea.fs_read]: Object.freeze([PolicyAccessType.FS_READ]),
    [PolicyArea.fs_write]: Object.freeze([PolicyAccessType.FS_WRITE]),
    [PolicyArea.fs_mmap_paths]: Object.freeze([PolicyAccessType.FS_MMAP]),
    [PolicyArea.web_read]: Object.freeze([
        PolicyAccessType.HTTP_ACCESS,
        PolicyAccessType.HTTP_GET,
    ]),
    [PolicyArea.web_write]: Object.freeze([
        PolicyAccessType.HTTP_POST,
        PolicyAccessType.HTTP_PUT,
        PolicyAccessType.HTTP_PATCH,
        PolicyAccessType.HTTP_OPTIONS,
        PolicyAccessType.HTTP_DELETE,
        PolicyAccessType.HTTP_HEAD,
    ]),
    [PolicyArea.web_dns]: Object.freeze([PolicyAccessType.DNS_ACCESS]),
    [PolicyArea.web_grpc]: Object.freeze([PolicyAccessType.GRPC_ACCESS]),
    [PolicyArea.web_tcp]: Object.freeze([PolicyAccessType.TCP_ACCESS]),
    [PolicyArea.web_ssh]: Object.freeze([PolicyAccessType.SSH_ACCESS]),
    [PolicyArea.web_udp]: Object.freeze([PolicyAccessType.UDP_ACCESS]),
    [PolicyArea.web_smtp]: Object.freeze([PolicyAccessType.SMTP_ACCESS]),
    [PolicyArea.web_adb]: Object.freeze([PolicyAccessType.ADB_ACCESS]),
    [PolicyArea.web_postgres]: Object.freeze([PolicyAccessType.POSTGRES_ACCESS]),
    [PolicyArea.web_mysql]: Object.freeze([PolicyAccessType.MYSQL_ACCESS]),
    [PolicyArea.web_redis]: Object.freeze([PolicyAccessType.REDIS_ACCESS]),
    [PolicyArea.web_mongodb]: Object.freeze([PolicyAccessType.MONGODB_ACCESS]),
    [PolicyArea.web_mqtt]: Object.freeze([PolicyAccessType.MQTT_ACCESS]),
    [PolicyArea.web_amqp]: Object.freeze([PolicyAccessType.AMQP_ACCESS]),
    [PolicyArea.web_kafka]: Object.freeze([PolicyAccessType.KAFKA_ACCESS]),
    [PolicyArea.web_nats]: Object.freeze([PolicyAccessType.NATS_ACCESS]),
    [PolicyArea.web_ftp]: Object.freeze([PolicyAccessType.FTP_ACCESS]),
    [PolicyArea.web_smb]: Object.freeze([PolicyAccessType.SMB_ACCESS]),
    [PolicyArea.web_nfs]: Object.freeze([PolicyAccessType.NFS_ACCESS]),
    [PolicyArea.web_ldap]: Object.freeze([PolicyAccessType.LDAP_ACCESS]),
    [PolicyArea.web_imap]: Object.freeze([PolicyAccessType.IMAP_ACCESS]),
    [PolicyArea.web_pop3]: Object.freeze([PolicyAccessType.POP3_ACCESS]),
    [PolicyArea.web_websocket]: Object.freeze([PolicyAccessType.WEBSOCKET_ACCESS]),
});

export function policyAreaAccessTypes(area: PolicyArea): readonly PolicyAccessType[] {
    return POLICY_AREA_ACCESS_TYPES[area];
}

export function policyAreaForAccessType(accessType: PolicyAccessType): PolicyArea {
    for (const area of POLICY_AREAS) {
        if (POLICY_AREA_ACCESS_TYPES[area].includes(accessType)) return area;
    }
    throw new Error(`Policy access type is not assigned to an area: ${accessType}`);
}

export type PolicySnapshot = {
    policies: Policy[];
};

export class PolicyResult {
    constructor(
        readonly evaluatedUri: string,
        readonly evaluatedAccessType: PolicyAccessType,
        readonly matchedPattern: string,
        readonly matchedLifetime: PolicyLifetime,
        readonly matchedStatus: PolicyResponse,
        readonly matchedReason: string,
        readonly resolutionSource: PolicyResolutionSource
    ) {
    }

    static of(data: {
        evaluatedUri: string,
        evaluatedAccessType: PolicyAccessType,
        matchedPattern: string,
        matchedLifetime: PolicyLifetime,
        matchedStatus: PolicyResponse,
        matchedReason: string,
        resolutionSource: PolicyResolutionSource
    }) {
        return new PolicyResult(
            data.evaluatedUri,
            data.evaluatedAccessType,
            data.matchedPattern,
            data.matchedLifetime,
            data.matchedStatus,
            data.matchedReason,
            data.resolutionSource
        )
    }

    toDenyMessage(): string {
        if (this.resolutionSource === PolicyResolutionSource.SYSTEM) {
            return [
                `ACCESS ${this.matchedStatus}`,
                "Automatic SYSTEM block: generated by the policy runtime, not a user or LLM decision and not an explicit user deny policy.",
                "This is a fail-closed safeguard or configured fallback default; see the reason below.",
                `The uri '${this.evaluatedUri}' had an attempted access of type ${this.evaluatedAccessType}`,
                `System result scope: '${this.matchedPattern}'`,
                `Automatic block reason: ${this.matchedReason}`,
                `Policy resolution source: ${this.resolutionSource}`,
                `System result lifetime: ${this.matchedLifetime} (result metadata; does not mean a previous approval expired).`,
                "Diagnose the automatic block using the reason above; do not assume that requesting new user approval is the fix. Do not bypass policy enforcement.",
            ].join("\n");
        }

        return [
            `ACCESS ${this.matchedStatus}`,
            `The uri '${this.evaluatedUri}' had an attempted access of type ${this.evaluatedAccessType}`,
            `The policy for uri (and any subfiles without own policies) '${this.matchedPattern}' was triggered`,
            `Policy reason for why this was denied: ${this.matchedReason}`,
            `Policy resolution source: ${this.resolutionSource}`,
            `Policy lifetime: ${this.matchedLifetime}`,
            `This is not an OS err, This is a wakeup-call; rethink what you're attempting, is this what your task requires?`,
            `If this is truly what the user, or your super-agent asked for, report back to them for clarification`
        ].join("\n");
    }
}

export enum PolicyResponse {
    ALLOWED = "ALLOWED",
    DENIED = "DENIED",
}

export const MAX_GLOBAL_POLICY_REASON_BYTES = 4_096;

export enum PolicyLifetime {
    ONCE = "ONCE",
    SESSION = "SESSION",
    LOCAL = "LOCAL",
    GLOBAL = "GLOBAL",
}

export enum PolicyResolutionSource {
    SYSTEM = "SYSTEM",
    EXISTING_USER_POLICY = "EXISTING_USER_POLICY",
    NEW_USER_DECISION = "NEW_USER_DECISION",
    NEW_AGENT_DECISION = "NEW_AGENT_DECISION",
    NEW_DEFAULT_LLM_DECISION = "NEW_DEFAULT_LLM_DECISION",
}

export function isFilesystemAccess(accessType: string): boolean {
    return accessType === PolicyAccessType.FS_READ || accessType === PolicyAccessType.FS_WRITE
        || accessType === PolicyAccessType.FS_MMAP;
}

const FILESYSTEM_USER_LIFETIMES: readonly PolicyLifetime[] = Object.freeze([
    PolicyLifetime.ONCE, PolicyLifetime.SESSION, PolicyLifetime.LOCAL,
]);
const NETWORK_USER_LIFETIMES: readonly PolicyLifetime[] = Object.freeze([
    ...FILESYSTEM_USER_LIFETIMES, PolicyLifetime.GLOBAL,
]);

export function userPolicyLifetimes(accessType: PolicyAccessType): readonly PolicyLifetime[] {
    return isFilesystemAccess(accessType) ? FILESYSTEM_USER_LIFETIMES : NETWORK_USER_LIFETIMES;
}

export const isModifyingAccess = (accessType: PolicyAccessType): boolean =>
    accessType !== PolicyAccessType.FS_READ && accessType !== PolicyAccessType.HTTP_GET;

export const isPersistedLifetime = (lifetime: PolicyLifetime): boolean =>
    lifetime === PolicyLifetime.LOCAL || lifetime === PolicyLifetime.GLOBAL;
