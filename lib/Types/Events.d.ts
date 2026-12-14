import type { BusinessAgentUpdate, ChatAssignmentUpdate } from './BusinessAgent.js';
export type BusinessEventMap = {
    'agent.update': BusinessAgentUpdate;
    'chat-assignment.update': ChatAssignmentUpdate;
};
