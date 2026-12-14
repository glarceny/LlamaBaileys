export function getNativeFlowName(content: any): string | undefined;
export function getBizNodeForMessage(message: any): {
    tag: string;
    attrs: any;
    content: any[];
} | undefined;
export function isLegacyInteractiveMessage(message: any): boolean;
