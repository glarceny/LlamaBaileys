export const SECRET_ENC_TYPE: {
    EVENT_EDIT: number;
    MESSAGE_EDIT: number;
    MESSAGE_SCHEDULE: number;
    POLL_EDIT: number;
    POLL_ADD_OPTION: number;
};
export const MESSAGE_EDIT_WINDOW_SECONDS: number;
export const getMessageAddonEnvelope: (message: any) => any;
export const getMessageAddonKind: (message: any) => any;
export const toMessageSecretBytes: (secret: any) => Uint8Array | undefined;
export const getMessageSecret: (message: any) => Uint8Array | undefined;
export const makeAddonParentLookup: (getMessage: any) => any;
export const buildAddonJidCandidates: (original: any, addon: any) => any[];
export const decryptMessageAddon: (input: any, deps: any) => Promise<any>;
