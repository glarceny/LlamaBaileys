export function useSqliteAuthState(dbPath: any, ownedDatabase: any): Promise<{
    state: {
        creds: any;
        keys: {
            get: (type: any, ids: any) => {};
            set: (data: any) => void;
            list: (type: any) => AsyncGenerator<readonly [string, any]>;
            listIds: (type: any) => AsyncGenerator<string>;
        };
    };
    saveCreds: () => void;
    close: () => any;
}>;
