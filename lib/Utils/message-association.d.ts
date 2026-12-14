export const newsletterAssociationTypes: Record<number, string>;
export const messageAckKey: (jid: string, id: string) => string;
export const getNewsletterAssociationType: (associationType: number | undefined) => string | undefined;
export const resolveMessageAssociation: (input: {
    association?: { type: string; parent?: any };
    albumParentKey?: any;
    content: any;
    options?: any;
    jid: string;
}) => { associationType: number | undefined; parentKey: any };
export const getMessageAssociationType: (message: any) => number | undefined;
export const associateMessage: (
    message: any,
    associationType: number,
    parentKey: any,
    isNewsletterMutation: boolean,
    jid: string
) => void;
