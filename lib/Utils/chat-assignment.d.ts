import type { BusinessAgent, BusinessAgentUpdate, ChatAssignmentDirectory, ChatAssignmentUpdate } from '../Types/BusinessAgent.js';
export type AssignmentUpdate = BusinessAgentUpdate | ChatAssignmentUpdate;
export type AssignmentMapping = {
    getLIDForPN: (jid: string, opts?: {
        useUSync?: boolean;
    }) => Promise<string | null>;
    getPNForLID: (jid: string) => Promise<string | null>;
};
export type AssignmentContact = {
    id?: string;
    name?: string;
    verifiedName?: string;
};
export type AssignmentMutation = {
    index: string[];
    operation?: number;
    syncAction: {
        value?: any;
    };
};
export function agentIdOf(agent: string | BusinessAgent): string;
export function chatJid(jid: string): string | undefined;
export function alternateChat(jid: string, mapping: AssignmentMapping): Promise<string | null | undefined>;
export function assignedAgent(chats: ChatAssignmentDirectory['chats'], jid: string, mapping: AssignmentMapping): Promise<string | undefined>;
export function assignedChats(chats: ChatAssignmentDirectory['chats'], agentId: string, mapping: AssignmentMapping): Promise<string[]>;
export function describeAgent(agent: ChatAssignmentDirectory['agents'][number], me?: AssignmentContact): BusinessAgent;
export function parseAssignment(mutation: AssignmentMutation, me?: AssignmentContact): AssignmentUpdate | undefined;
export function emitAssignmentUpdate(ev: {
    emit: (event: string, data: any) => any;
}, update: AssignmentUpdate): void;
export function missingAfterSnapshot(previous: ChatAssignmentDirectory | undefined, next: ChatAssignmentDirectory | undefined, updates: AssignmentUpdate[], mapping: AssignmentMapping, me?: AssignmentContact): Promise<AssignmentUpdate[]>;
export function applyAssignments(previous: ChatAssignmentDirectory | undefined, mutations: AssignmentMutation[], mapping: AssignmentMapping, me?: AssignmentContact, historical?: number): Promise<{
    agents: ChatAssignmentDirectory['agents'];
    chats: ChatAssignmentDirectory['chats'];
    updates: AssignmentUpdate[];
}>;
