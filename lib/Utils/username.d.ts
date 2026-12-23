export type UsernameValidationError =
    | 'INVALID_CHARACTER'
    | 'INVALID_LENGTH'
    | 'INVALID_NO_LETTERS'
    | 'INVALID_PERIODS'
    | 'INVALID_DOMAIN_SUFFIX'
    | 'INVALID_WWW_PREFIX'
    | 'INVALID_WORD';

export function validateUsername(username: string): UsernameValidationError | undefined;
export function isUsernameKey(key: string): boolean;
export function normalizeUsername(username: string): string;
export function getMessageKeyUsernames(key: any): { id: any; username: any }[];
export function getGroupMetadataUsernames(metadata: any): { id: any; username: any }[];
