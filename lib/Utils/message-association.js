import { HttpError } from '../Addon/index.js';
import { AssociationType } from '../Types/Message.js';
import { messageAssociationTypes } from '../Types/MessageAssociation.js';
import { isJidBroadcast, isJidNewsletter, jidNormalizedUser } from '../WABinary/index.js';

/**
 * Channel delivery meta values for media associations
 * (Baileys 7.2 `newsletterAssociationTypes`). WA Web publishes
 * `message_association_type` on the channel stanza for these.
 */
export const newsletterAssociationTypes = {
    [AssociationType.MEDIA_POLL]: 'media_poll',
    [AssociationType.HD_IMAGE_DUAL_UPLOAD]: 'hd_image_dual_upload',
    [AssociationType.HD_VIDEO_DUAL_UPLOAD]: 'hd_video_dual_upload',
    [AssociationType.HEVC_VIDEO_DUAL_UPLOAD]: 'hevc_video_dual_upload'
};

/**
 * Key used to match a sent message with its server ack. Channels keep the raw
 * jid; everything else is normalized to the phone-number form, like Baileys 7.2.
 */
export const messageAckKey = (jid, id) => JSON.stringify([isJidNewsletter(jid) ? jid : jidNormalizedUser(jid), id]);

/** The channel `message_association_type` value for an association, if it has one. */
export const getNewsletterAssociationType = associationType =>
    typeof associationType === 'number' ? newsletterAssociationTypes[associationType] : undefined;

/**
 * Validate the `association` / `albumParentKey` send options exactly like
 * Baileys 7.2 (`messages-send.ts`) and resolve them to a numeric association
 * type plus the parent key.
 *
 * Throws an HttpError with statusCode 400 on invalid input.
 */
export const resolveMessageAssociation = ({ association, albumParentKey, content, options = {}, jid }) => {
    if (association && albumParentKey) {
        throw new HttpError('Use either association or albumParentKey', { statusCode: 400 });
    }

    const parent = association?.parent;
    const parentKey = parent ? ('key' in parent ? parent.key : parent) : albumParentKey;
    let associationType;
    if (association) {
        const { type } = association;
        const isImage = 'image' in content;
        const isVideo = 'video' in content;
        const expectedContent =
            type === 'HD'
                ? !isImage && !isVideo && 'image or video'
                : type.endsWith('_VIDEO_DUAL_UPLOAD')
                    ? !isVideo && 'video'
                    : (type === 'MEDIA_POLL' || type.endsWith('_IMAGE_DUAL_UPLOAD')) && !isImage && 'image';
        if (expectedContent) {
            throw new HttpError(`Association type ${type} requires ${expectedContent} content`, { statusCode: 400 });
        }

        const name = type === 'HD' ? (isImage ? 'HD_IMAGE_DUAL_UPLOAD' : 'HD_VIDEO_DUAL_UPLOAD') : type;
        if (!Object.prototype.hasOwnProperty.call(messageAssociationTypes, name)) {
            throw new HttpError(`Unknown association type ${type}`, { statusCode: 400 });
        }

        associationType = messageAssociationTypes[name];
        const isEditMsg = 'edit' in content && !!content.edit;
        if (
            (associationType === AssociationType.HD_IMAGE_DUAL_UPLOAD ||
                associationType === AssociationType.HD_VIDEO_DUAL_UPLOAD ||
                associationType === AssociationType.HEVC_VIDEO_DUAL_UPLOAD) &&
            (isEditMsg ||
                ('viewOnce' in content && content.viewOnce) ||
                options.broadcast ||
                isJidBroadcast(jid) ||
                ('video' in content && (content.ptv || content.gifPlayback)))
        ) {
            throw new HttpError(`Association type ${type} requires a regular ${isImage ? 'image' : 'video'}`, {
                statusCode: 400
            });
        }
    }

    return { associationType, parentKey };
};

/**
 * The association type carried by a generated message, looking through an edit
 * payload too (media poll edits and channel mutations attach it there).
 */
export const getMessageAssociationType = message => {
    const direct = message?.messageContextInfo?.messageAssociation?.associationType;
    if (typeof direct === 'number') {
        return direct;
    }

    const edited = message?.protocolMessage?.editedMessage;
    const editedType = edited?.messageContextInfo?.messageAssociation?.associationType;
    return typeof editedType === 'number' ? editedType : undefined;
};

/**
 * Write `messageContextInfo.messageAssociation = { associationType, parentMessageKey }`
 * on the child, mirroring Baileys 7.2 `associateMessage`.
 *
 * - legacy album associations stay on the outer message, even for edits
 * - media poll images are wrapped in `pollCreationOptionImageMessage`
 * - non-channel HD images are wrapped in `associatedChildMessage` so clients
 *   that do not know the association skip the child instead of showing it
 */
export const associateMessage = (message, associationType, parentKey, isNewsletterMutation, jid) => {
    const edit = message.message?.protocolMessage;
    // Legacy album associations are written on the outer message, including for edits.
    const attachToEdit =
        associationType !== AssociationType.MEDIA_ALBUM &&
        (isNewsletterMutation || (associationType === AssociationType.MEDIA_POLL && !!edit?.editedMessage));
    const child = attachToEdit ? edit?.editedMessage : message.message;
    if (!child) {
        return;
    }

    const { messageContextInfo, ...payload } = child;
    const childContext = {
        ...messageContextInfo,
        messageAssociation: { associationType, parentMessageKey: parentKey }
    };
    if (associationType === AssociationType.MEDIA_POLL) {
        const wrapped = { pollCreationOptionImageMessage: { message: payload }, messageContextInfo: childContext };
        if (attachToEdit && edit) {
            edit.editedMessage = wrapped;
        } else {
            message.message = wrapped;
        }
    } else if (associationType === AssociationType.HD_IMAGE_DUAL_UPLOAD && !isJidNewsletter(jid)) {
        // WA Web wraps HD images so clients that do not recognize the association skip the child.
        message.message = { associatedChildMessage: { message: payload }, messageContextInfo: childContext };
    } else {
        child.messageContextInfo = childContext;
    }
};
