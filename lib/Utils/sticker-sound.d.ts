export function canCarryStickerSound(jid: string | undefined): boolean;
export function readStickerSound(sound: any, opts?: any): Promise<{
    audio: Buffer;
    mimetype: string;
    seconds: number;
}>;
export function wrapSoundSticker(content: any): any;
