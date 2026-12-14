import { proto } from '../../WAProto/index.js';
// export the WAMessage Prototypes
export { proto as WAProto };
// Lia@Changes 03-02-26 --- Add exported message-related enum types from proto.Message
export const AssociationType = proto.MessageAssociation.AssociationType;
// The bundled proto predates STREAMED_HEVC_VIDEO_DUAL_UPLOAD (25). The codec writes
// unknown enum values as integers, so completing the enum is enough to use it.
if (AssociationType.STREAMED_HEVC_VIDEO_DUAL_UPLOAD === undefined) {
    AssociationType.STREAMED_HEVC_VIDEO_DUAL_UPLOAD = 25;
}
export const ButtonHeaderType = proto.Message.ButtonsMessage.HeaderType;
export const ButtonType = proto.Message.ButtonsMessage.Button.Type;
export const CarouselCardType = proto.Message.InteractiveMessage.CarouselMessage.CarouselCardType;
export const ListType = proto.Message.ListMessage.ListType;
export const ProtocolType = proto.Message.ProtocolMessage.Type;
export const WAMessageStubType = proto.WebMessageInfo.StubType;
export const WAMessageStatus = proto.WebMessageInfo.Status;
export var WAMessageAddressingMode;
(function (WAMessageAddressingMode) {
    WAMessageAddressingMode["PN"] = "pn";
    WAMessageAddressingMode["LID"] = "lid";
})(WAMessageAddressingMode || (WAMessageAddressingMode = {}));
