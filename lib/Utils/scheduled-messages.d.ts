export const SCHEDULED_MESSAGE_RETENTION_SECONDS: number;
export const SCHEDULED_MESSAGE_LIMIT_NACK_CODE: 419;

export type ScheduledMessageMeta = {
    scheduledTimestamp: number;
    revealKeyId: string;
    revealKey?: Uint8Array;
};

export type PendingScheduledMessage = {
    key: any;
    pushName?: string | null;
    verifiedBizName?: string | null;
    encIv: string;
    encPayload: string;
    outerMessageSecret?: string;
    revealKey?: string;
    scheduledTimestamp: number;
};

export function parseScheduledMessageMeta(stanza: any): ScheduledMessageMeta | undefined;
export function decodeScheduledMessageRevealKey(rk: string): Uint8Array | undefined;
export function decryptConditionalRevealMessage(
    message: any,
    revealKey: Uint8Array,
    outerMessageSecret?: Uint8Array | null
): any;
export function pendingScheduledMessageCacheKey(revealKeyId: string): string;
export function orphanRevealKeyCacheKey(revealKeyId: string): string;
export function sentScheduledMessageCacheKey(chatJid: string, messageId: string): string;
export function cancelledScheduledMessageCacheKey(revealKeyId: string): string;
export function getUnschedulableReason(message: any): string | undefined;
export function encryptScheduledMessage(message: any): {
    revealKey: Uint8Array;
    revealKeyId: string;
    encIv: Uint8Array;
    encPayload: Uint8Array;
    messageSecret: Uint8Array;
    wrapped: any;
};
export function buildScheduledMessageMetaNode(
    revealKeyId: string,
    schedule?: { scheduledTimestamp: number; revealKey: Uint8Array }
): any;
