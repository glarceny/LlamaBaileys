export { proto as WAProto };
export const AssociationType: typeof proto.MessageAssociation.AssociationType & { STREAMED_HEVC_VIDEO_DUAL_UPLOAD: 25 };
export const ButtonHeaderType: typeof proto.Message.ButtonsMessage.HeaderType;
export const ButtonType: typeof proto.Message.ButtonsMessage.Button.Type;
export const CarouselCardType: typeof proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType;
export const ListType: typeof proto.Message.ListMessage.ListType;
export const ProtocolType: typeof proto.Message.ProtocolMessage.Type;
export const WAMessageStubType: typeof proto.WebMessageInfo.StubType;
export const WAMessageStatus: typeof proto.WebMessageInfo.Status;
export const WAMessageAddressingMode: any;
import { proto } from '../../WAProto/index.js';

/** One sticker of a sticker pack: a WebP (or an image convertible with sharp), its emojis and label */
export type StickerPackSticker = {
    data: any;
    emojis?: string[];
    accessibilityLabel?: string;
};

/** A sticker pack sent as a `stickerPackMessage`, built from 1 to 60 stickers and a cover */
export type StickerPackOptions = {
    name: string;
    publisher: string;
    cover: any;
    description?: string;
    packId?: string;
    stickers: StickerPackSticker[];
};

/** Option on sendMessage: schedule the message to go out later, in unix seconds or as a Date */
export type ScheduledMessageOptions = {
    scheduledTimestamp?: Date | number;
};
