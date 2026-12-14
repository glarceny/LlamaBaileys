export type DisconnectInitiator = 'local' | 'server' | 'transport';
export type ReconnectContext = {
    /** the error that closed the connection */
    error: Error | undefined;
    /** the Boom status code of `error`, if any (see DisconnectReason) */
    statusCode: number | undefined;
    /** who ended the connection */
    initiatedBy: DisconnectInitiator;
    /** 1 for the first reconnect after a connection opened or `connect()` was called */
    attempt: number;
    /** whether the account is paired (`creds.me` is set) */
    isLoggedIn: boolean;
};
/** Returns the delay in ms before reconnecting, or `false` to stay disconnected. */
export type ReconnectPolicy = (context: ReconnectContext) => number | false;
export function defaultReconnectPolicy(context: ReconnectContext): number | false;
