export function useMultiFileAuthState(folder: any): Promise<{
    state: {
        creds: any;
        keys: {
            get: (type: any, ids: any) => Promise<{}>;
            set: (data: any) => Promise<void>;
            list: (type: any) => AsyncGenerator<readonly [string, any]>;
            listIds: (type: any) => AsyncGenerator<string>;
        };
    };
    saveCreds: () => Promise<any>;
}>;
