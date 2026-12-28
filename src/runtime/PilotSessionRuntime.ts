import type {ExtensionContext} from "@earendil-works/pi-coding-agent";
import PolicyRuntime from "../policy/PolicyRuntime";
import {PolicyDao} from "../storage/PolicyDao";
import {SqliteDatabase} from "../storage/sqlite.js";
import {UiDecisionFlowManager} from "../tui/UiDecisionFlowManager.js";
import {UiDecisionFlowQueue} from "../tui/UiDecisionFlowQueue.js";
import type {PolicySlips} from "../policy/PolicySlips.js";
import {PolicyDecisionFlow} from "../policy/PolicyDecisionFlow";
import {PolicyDefaultJsonStorage, PolicyDefaultJsonStorageInterface} from "../policy/defaults";
import type {HostCredentialIpcOptions} from "../policy/network/ipc/HostCredentialIpc.js";
import {
    PolicyApprovalAuditLog,
    type PolicyApprovalAuditLogInterface,
} from "../policy/PolicyApprovalAuditLog.js";
import {NativeFuseSessionBroker} from "../policy/path/native/NativeFuseSessionBroker.js";
import {
    HostCredentialIpcConfigStore,
    type HostCredentialIpcConfigStoreInterface,
} from "../policy/network/ipc/HostCredentialIpcConfig.js";

export type PilotSessionRuntimeOptions = {
    openDatabase?: () => SqliteDatabase;
    policyDefaultsStore?: PolicyDefaultJsonStorageInterface;
    credentialIpcConfigStore?: HostCredentialIpcConfigStoreInterface;
    approvalAuditLog?: PolicyApprovalAuditLogInterface;
    approvalAuditDirectory?: string;
    policySlips?: PolicySlips;
    /** Changes in whether the root UI is waiting for a human policy decision. No initial event or request data. */
    onHumanPolicyWaitChange?: (active: boolean) => void;
};

export type PilotSessionRuntimeInterface = {
    readonly policyRuntime: PolicyRuntime;
    readonly decisionFlows: UiDecisionFlowManager;
    readonly fullNetworkInspection: boolean;
    readonly hostCredentialIpc?: HostCredentialIpcOptions;
    readonly nativeFuseSessionBroker?: NativeFuseSessionBroker;
    start?(): void | Promise<void>;
    setFullNetworkInspection(enabled: boolean): void;
    beginShutdown(): void;
    close(): void | Promise<void>
}

export class PilotSessionRuntime implements PilotSessionRuntimeInterface {
    readonly policyRuntime: PolicyRuntime;
    readonly decisionFlows: UiDecisionFlowManager;
    readonly hostCredentialIpc: HostCredentialIpcOptions;
    readonly nativeFuseSessionBroker: NativeFuseSessionBroker;

    private readonly decisionFlowQueue: UiDecisionFlowQueue;
    private database: SqliteDatabase | null;
    private fullNetworkInspectionEnabled = true;

    constructor(ctx: ExtensionContext, options: PilotSessionRuntimeOptions = {}) {
        this.decisionFlowQueue = new UiDecisionFlowQueue();
        this.nativeFuseSessionBroker = new NativeFuseSessionBroker();
        const database = (options.openDatabase ?? (() => SqliteDatabase.readwrite("pilot")))();
        try {
            const policyDao = new PolicyDao(database);
            policyDao.initializeSchema();

            const onHumanPolicyWaitChange = options.onHumanPolicyWaitChange;
            const uiManager = new UiDecisionFlowManager(
                ctx,
                this.decisionFlowQueue,
                onHumanPolicyWaitChange && ((kind, active) => {
                    if (kind === "permission") return onHumanPolicyWaitChange(active);
                }),
            );
            const pathDecisionFlow = new PolicyDecisionFlow({decisionFlows: uiManager, slips: options.policySlips});

            const defaultsStore = options.policyDefaultsStore ?? new PolicyDefaultJsonStorage();
            const sessionIdentifier = ctx.sessionManager.getSessionId();
            const approvalAudit = options.approvalAuditLog
                ?? new PolicyApprovalAuditLog(sessionIdentifier, options.approvalAuditDirectory);
            this.policyRuntime = new PolicyRuntime(
                sessionIdentifier,
                policyDao,
                pathDecisionFlow,
                defaultsStore,
                undefined,
                approvalAudit,
            );
            this.decisionFlows = uiManager;
            this.hostCredentialIpc = (
                options.credentialIpcConfigStore ?? new HostCredentialIpcConfigStore()
            ).load(process.env);
            this.database = database;
        } catch (error) {
            database.close();
            throw error;
        }
    }

    async start(): Promise<void> {
        await this.nativeFuseSessionBroker.start();
    }

    get fullNetworkInspection(): boolean {
        return this.fullNetworkInspectionEnabled;
    }

    setFullNetworkInspection(enabled: boolean): void {
        this.fullNetworkInspectionEnabled = enabled;
    }

    beginShutdown(): void {
        this.policyRuntime.beginShutdown();
        this.decisionFlowQueue.close();
        this.nativeFuseSessionBroker.beginShutdown();
    }

    close(): Promise<void> {
        this.beginShutdown();
        const closeDatabase = () => {
            const database = this.database;
            this.database = null;
            database?.close();
        };
        return this.nativeFuseSessionBroker.close().finally(closeDatabase);
    }
}
