/** `state` of your own username: `RESERVED` usernames are held for the account but not yet active */
export type UsernameState = 'ACTIVE' | 'RESERVED';

export type UsernameInfo = {
    username: string | null;
    state: UsernameState | null;
    /** the username key (PIN) people need to start a chat with you by username */
    key: string | null;
};

export type UsernameAvailability = {
    available: boolean;
    suggestions: string[];
};

/** Codes WhatsApp sends when a username or username key request fails, on `HttpError.output.statusCode` */
export const UsernameErrorCode: {
    readonly NOT_AVAILABLE: 40601;
    readonly SET_OVER_LIMIT: 40602;
    readonly CHANGE_BLOCKED: 40603;
    readonly KEY_REQUESTOR_RATE_LIMITED: 42901;
    readonly KEY_REQUESTEE_RATE_LIMITED: 42902;
};

export type UsernameUpdate = {
    id: string | null | undefined;
    username: string | null | undefined;
};

export type ResolvedUsername = { lid: string; username: string } | { keyRequired: true } | null;
