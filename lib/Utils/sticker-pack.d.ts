export const MAX_STICKERS_PER_PACK: 60;
export const MAX_STICKER_PACK_EMOJIS: 180;
export const MAX_STICKER_PACK_ENTRY_BYTES: number;
export const MAX_STICKER_PACK_SOURCE_BYTES: number;
export function buildStoredZip(entries: { name: string; data: Buffer }[]): Buffer;
export function prepareStickerPackMessage(pack: any, options: any): Promise<any>;
