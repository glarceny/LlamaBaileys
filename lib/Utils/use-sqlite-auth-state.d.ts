export const sqliteDriverLoaders: {
    'better-sqlite3': () => Promise<any>;
    'node:sqlite': () => Promise<any>;
    'bun:sqlite': () => Promise<any>;
};
export function useSqliteAuthState(dbPath: any, ownedDatabase?: any, options?: {
    driver?: 'better-sqlite3' | 'node:sqlite' | 'bun:sqlite';
}): Promise<{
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
