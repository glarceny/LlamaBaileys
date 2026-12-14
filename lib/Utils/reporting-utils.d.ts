export function shouldIncludeReportingToken(message: any): boolean;
export function getReportingTokenContent(messageBytes: any): any;
export function getReportingTokenKey(messageSecret: any, stanzaId: any, senderJid: any, remoteJid: any): any;
export function getMessageReportingToken(msgProtobuf: any, message: any, key: any): Promise<{
    tag: string;
    attrs: {};
    content: {
        tag: string;
        attrs: {
            v: string;
        };
        content: any;
    }[];
} | null>;
