/** A device that can take responsibility for WhatsApp Business chats. */
export interface BusinessAgent {
    id: string;
    name: string;
    /** Zero is the primary device. -1 means the device is unknown. */
    deviceId: number;
    deleted: boolean;
    isMe: boolean;
}
export interface ChatAssignmentUpdate {
    jid: string;
    /** An empty string clears the assignment. */
    agentId: string;
}
export interface BusinessAgentUpdate extends BusinessAgent {
    /** A hard removal drops the agent from getAgents(). */
    removed: boolean;
}
/** The synced `chatAssignments` directory kept on the regular app-state LTHash state. */
export interface ChatAssignmentDirectory {
    /** True once a snapshot covering every existing assignment has been applied. */
    complete: boolean;
    agents: Omit<BusinessAgent, 'isMe'>[];
    chats: Record<string, string>;
}
