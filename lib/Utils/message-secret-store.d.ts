export const getEphemeralExpiration: (message: any) => any;
export const getMessageSecretKeyId: (key: any, meId: any) => string | undefined;
export class MessageSecretStore {
    constructor(keys: any, getMeId: any, logger: any, lidMapping: any);
    keys: any;
    getMeId: any;
    logger: any;
    lidMapping: any;
    recent: Map<any, any>;
    pending: Map<any, any>;
    inFlight: Map<any, any>;
    flushScheduled: boolean;
    retryTimer: any;
    retryDelayMs: number;
    closed: boolean;
    runDetached: any;
    recentGet(id: any): any;
    recentSet(id: any, record: any): void;
    remember(key: any, message: any, timestampS?: any, ephemeralS?: any): void;
    rememberMessages(messages: any): void;
    get(key: any): Promise<any>;
    flush(): Promise<any>;
    forget(keys: any): void;
    drop(ids: any): void;
    close(): void;
    serial(task: any): any;
    scheduleFlush(): void;
    scheduleRetry(): void;
}
