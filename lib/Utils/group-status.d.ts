export const MAX_STATUS_MENTIONS: number;
export const isGroupStatusAddon: (message: any) => boolean;
export const wrapGroupStatusMessage: (message: any) => any;
export const hasGroupStatusWrapper: (message: any) => boolean;
export const isGroupStatusStanza: (node: any) => boolean;
export const isGroupStatusMessage: (msg: any) => boolean;
export const generateStatusMentionMessage: (statusKey: any, target: any) => any;
export const getStatusMentionMetaAttrs: (target: any) => Record<string, string>;
export const getStatusMention: (message: any) => any;
