import { HttpError } from '../Addon/index.js';
import { jidDecode } from '../WABinary/index.js';
/**
 * The `<biz>` child WhatsApp requires on an outgoing interactive message, as WA Web builds it
 * (WAWebE2EProtoUtils.getBizNode). Receivers drop a list or buttons message without it, and
 * ignore native flow buttons whose flow name does not match it.
 */
/** Native flow name for a button name, as WA Web maps it (WAWebBizTemplateAndInteractiveMessagesUtils.getNativeFlowNameByButtonName). */
const BUTTON_NAME_TO_NATIVE_FLOW = {
    offer_payment_account: 'offer_payment_account',
    review_and_pay: 'order_details',
    payment_info: 'payment_info',
    br_payment_state: 'br_payment_state',
    review_order: 'order_status',
    order_status: 'order_status',
    payment_status: 'payment_status',
    payment_method: 'payment_method',
    open_webview: 'message_with_link',
    message_with_link_status: 'message_with_link_status',
    cta_url: 'cta_url',
    cta_call: 'cta_call',
    quick_reply: 'quick_reply',
    catalog_message: 'catalog_message',
    cta_catalog: 'cta_catalog',
    cta_copy: 'cta_copy',
    galaxy_message: 'galaxy_message',
    payment_reminder: 'payment_reminder',
    booking_confirmation: 'booking_confirmation',
    booking_status: 'booking_confirmation',
    call_permission_request: 'call_permission_request',
    payment_request: 'payment_request',
    api_signup: 'api_signup',
    inapp_signup: 'inapp_signup',
    cta_app: 'cta_app',
    form_message: 'form_message'
};
/** The `<biz>` flow name that accepts any button set on the receiving side */
const MIXED_NATIVE_FLOW = 'mixed';
/** Own keys only, so a button named like an Object.prototype member (`constructor`) maps to `mixed` */
const nativeFlowByButtonName = (name) => name && Object.prototype.hasOwnProperty.call(BUTTON_NAME_TO_NATIVE_FLOW, name)
    ? BUTTON_NAME_TO_NATIVE_FLOW[name]
    : MIXED_NATIVE_FLOW;
/**
 * Native flow name for the `<biz>` node: always `mixed` for an interactive message. WA Web accepts
 * `mixed` for any button set (WAWebE2EProtoUtils.isValidNativeFlowName) and still validates each flow
 * from the buttons themselves. Legacy buttons keep their single native flow name.
 */
export const getNativeFlowName = (content) => {
    const interactive = content?.interactiveMessage;
    const legacyButtons = content?.buttonsMessage?.buttons;
    if (!interactive && legacyButtons?.length === 1 && legacyButtons[0].nativeFlowInfo?.name) {
        return nativeFlowByButtonName(legacyButtons[0].nativeFlowInfo.name);
    }
    if (interactive && !interactive.shopStorefrontMessage) {
        return MIXED_NATIVE_FLOW;
    }
    return undefined;
};
const unwrap = (content) => {
    for (let i = 0; i < 5 && content; i++) {
        const inner = content.ephemeralMessage ||
            content.viewOnceMessage ||
            content.viewOnceMessageV2 ||
            content.viewOnceMessageV2Extension ||
            content.documentWithCaptionMessage ||
            content.deviceSentMessage;
        if (!inner?.message) {
            break;
        }
        content = inner.message;
    }
    return content;
};
/**
 * `<biz>` for legacy buttons and lists. The phone apps only render these from a hosted business
 * sender, so the node carries the hosting attributes and a third-party `<quality_control>`.
 * Recipients see a "this business uses a secure service from Meta" notice in the chat.
 */
const hostedBizNode = (child) => ({
    tag: 'biz',
    attrs: { actual_actors: '2', host_storage: '2', privacy_mode_ts: String(Math.floor(Date.now() / 1000)) },
    content: [child, { tag: 'quality_control', attrs: { source_type: 'third_party' } }]
});
/**
 * The `<biz>` child WhatsApp requires on an outgoing buttons, list or interactive message.
 * Returns `undefined` for every other message.
 */
export const getBizNodeForMessage = (message) => {
    const content = unwrap(message);
    if (!content) {
        return undefined;
    }
    if (content.listMessage) {
        return { tag: 'biz', attrs: {}, content: [{ tag: 'list', attrs: { type: 'product_list', v: '2' } }] };
    }
    const nativeFlowName = getNativeFlowName(content);
    if (nativeFlowName) {
        return {
            tag: 'biz',
            attrs: {},
            content: [
                {
                    tag: 'interactive',
                    attrs: { type: 'native_flow', v: '1' },
                    content: [{ tag: 'native_flow', attrs: { v: '9', name: nativeFlowName } }]
                }
            ]
        };
    }
    // legacy buttons are still built by this fork, and the phone apps only render them from a hosted business
    if (content.buttonsMessage) {
        return hostedBizNode({
            tag: 'interactive',
            attrs: { type: 'native_flow', v: '1' },
            content: [{ tag: 'native_flow', attrs: { v: '9', name: MIXED_NATIVE_FLOW } }]
        });
    }
    return undefined;
};
/** Whether a message is a legacy buttons or list message (the ones the phones render only from a hosted business) */
export const isLegacyInteractiveMessage = (message) => {
    const content = unwrap(message);
    return !!(content?.buttonsMessage || content?.listMessage);
};
const MAX_QUICK_REPLY_BUTTONS = 10;
const MAX_CTA_BUTTONS = 3;
/**
 * Flows WA Web renders next to other buttons
 * (WAWebBizTemplateAndInteractiveMessagesUtils.supportedNativeFlowButtonNamesForInteractiveMsg)
 */
const GROUPABLE_NATIVE_FLOWS = new Set([
    'quick_reply',
    'cta_call',
    'cta_url',
    'cta_catalog',
    'catalog_message',
    'cta_copy',
    'galaxy_message',
    'order_status',
    'payment_reminder',
    'booking_confirmation',
    'payment_request',
    'api_signup',
    'inapp_signup',
    'cta_app',
    'form_message'
]);
/** Own keys only, so a button named like an Object.prototype member (`constructor`) is unknown */
const knownNativeFlow = (name) => name && Object.prototype.hasOwnProperty.call(BUTTON_NAME_TO_NATIVE_FLOW, name)
    ? BUTTON_NAME_TO_NATIVE_FLOW[name]
    : undefined;
/**
 * Whether buttons break the grouping WhatsApp requires: quick replies only (up to 10) or
 * call-to-action buttons only (up to 3), and every button after the first a flow WA Web groups.
 * WA Web derives no flow name for such a message and does not render it
 * (WAWebBizTemplateAndInteractiveMessagesUtils.buttonsViolateButtonImprovementsConstraints).
 */
export const nativeFlowButtonsBreakGrouping = (buttons) => {
    const first = buttons[0];
    if (!first) {
        return false;
    }
    const firstIsQuickReply = first.name === 'quick_reply';
    if (buttons.length > (firstIsQuickReply ? MAX_QUICK_REPLY_BUTTONS : MAX_CTA_BUTTONS)) {
        return true;
    }
    return buttons.slice(1).some(button => {
        const flow = knownNativeFlow(button.name);
        return ((flow !== undefined && !GROUPABLE_NATIVE_FLOWS.has(flow)) ||
            (button.name === 'quick_reply') !== firstIsQuickReply);
    });
};
export const checkNativeFlowButtonGrouping = (buttons, logger) => {
    if (nativeFlowButtonsBreakGrouping(buttons)) {
        logger?.warn({ count: buttons.length, names: buttons.map(b => b.name) }, 'native flow buttons break WhatsApp grouping rules; recipients may not see this message');
    }
};
export const mergeLimitedTimeOfferParams = (lto, existingParamsJson) => {
    if (!lto) {
        return existingParamsJson;
    }
    const expirationMs = lto.expirationTime instanceof Date ? lto.expirationTime.getTime() : lto.expirationTime;
    const offerPayload = {
        text: lto.text,
        url: lto.url ?? '',
        ...(lto.copyCode !== undefined ? { copy_code: lto.copyCode } : {}),
        ...(expirationMs !== undefined ? { expiration_time: expirationMs } : {})
    };
    let baseParams = {};
    if (existingParamsJson) {
        try {
            const parsed = JSON.parse(existingParamsJson);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                baseParams = parsed;
            }
        }
        catch {
            // ignore non-object caller JSON when attaching limited_time_offer
        }
    }
    return JSON.stringify({ ...baseParams, limited_time_offer: offerPayload });
};
/** The flow of a copy button */
const COPY_NATIVE_FLOW = 'cta_copy';
/** Interactive messages whose caller opted out of automatic per-device `cta_copy` patching */
const noHybridInteractivePatch = new WeakSet();
/** Whether an interactive native flow message carries a `cta_copy` button (carousels are excluded) */
const hasCopyButton = (message) => !!message?.nativeFlowMessage?.buttons?.some(button => button.name === COPY_NATIVE_FLOW);
const hasHeaderMedia = (header) => !!(header?.imageMessage || header?.videoMessage || header?.documentMessage || header?.locationMessage);
const parseCopyButtonParams = (paramsJson) => {
    try {
        const parsed = JSON.parse(paramsJson ?? '');
        if (typeof parsed?.copy_code !== 'string' || !parsed.copy_code) {
            return undefined;
        }
        return {
            displayText: typeof parsed.display_text === 'string' ? parsed.display_text : undefined,
            copyCode: parsed.copy_code
        };
    }
    catch {
        return undefined;
    }
};
/**
 * Converts a text-only `interactiveMessage` carrying a `cta_copy` button into a `limited_time_offer`
 * copy card on `messageParamsJson` (removing `cta_copy` from `buttons`).
 */
export const toCopyOfferMessage = (message) => {
    const { header, nativeFlowMessage } = message;
    const buttons = nativeFlowMessage?.buttons ?? [];
    if (hasHeaderMedia(header) || nativeFlowMessage?.messageParamsJson) {
        return undefined;
    }
    const copyIndex = buttons.findIndex(b => b.name === COPY_NATIVE_FLOW);
    if (copyIndex === -1) {
        return undefined;
    }
    const parsed = parseCopyButtonParams(buttons[copyIndex]?.buttonParamsJson);
    if (!parsed) {
        return undefined;
    }
    const title = header?.title || parsed.displayText || 'Copy code';
    const remainingButtons = buttons.filter((_, idx) => idx !== copyIndex);
    return {
        ...message,
        ...(header ? { header: { ...header, title: undefined } } : {}),
        nativeFlowMessage: {
            ...nativeFlowMessage,
            buttons: remainingButtons,
            messageParamsJson: JSON.stringify({
                limited_time_offer: {
                    text: title,
                    url: '',
                    copy_code: parsed.copyCode
                }
            })
        }
    };
};
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const containsWholeCode = (text, code) => new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(code)}(?![A-Za-z0-9_-])`).test(text);
const containsWholeUrl = (text, url) => new RegExp(`(?<![A-Za-z0-9_/:.?#&=%~+-])${escapeRegExp(url)}(?![A-Za-z0-9_/:.?#&=%~+-])`).test(text);
const stripLimitedTimeOfferParams = (paramsJson) => {
    try {
        const parsed = JSON.parse(paramsJson);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return undefined;
        }
        const rest = {};
        for (const [key, value] of Object.entries(parsed)) {
            if (key !== 'limited_time_offer') {
                rest[key] = value;
            }
        }
        return Object.keys(rest).length > 0 ? JSON.stringify(rest) : undefined;
    }
    catch {
        return undefined;
    }
};
const buildWithoutOfferCard = (message, buttons, paramsJson, bodyText) => {
    const remainingParams = stripLimitedTimeOfferParams(paramsJson);
    const nativeFlowMessage = {
        ...message.nativeFlowMessage,
        buttons
    };
    if (remainingParams !== undefined) {
        nativeFlowMessage.messageParamsJson = remainingParams;
    }
    else {
        delete nativeFlowMessage.messageParamsJson;
    }
    return {
        ...message,
        ...(bodyText !== undefined ? { body: { ...message.body, text: bodyText } } : {}),
        nativeFlowMessage
    };
};
/**
 * Adapts a `limited_time_offer` interactive message for linked devices (`device > 0`, e.g. WhatsApp Web),
 * which do not render `limited_time_offer` cards in chat bubbles. When the linked-device copy carries a
 * `cta_copy` button (either added here or already present), `limited_time_offer` is removed from
 * `messageParamsJson` (preserving any other keys) so linked devices receive a clean `interactiveMessage`
 * without mixing an offer card and `cta_copy`. Link-only offers and offers paired with `quick_reply`
 * keep the offer card and fall back to `cta_url` or body text so no details are lost.
 */
export const toLinkedDeviceOfferMessage = (message) => {
    const paramsJson = message.nativeFlowMessage?.messageParamsJson;
    if (!paramsJson) {
        return undefined;
    }
    let offer;
    try {
        const parsed = JSON.parse(paramsJson);
        if (parsed?.limited_time_offer && typeof parsed.limited_time_offer === 'object') {
            offer = parsed.limited_time_offer;
        }
    }
    catch {
        return undefined;
    }
    if (!offer) {
        return undefined;
    }
    const buttons = message.nativeFlowMessage?.buttons ?? [];
    const hasQuickReply = buttons.some(b => b.name === 'quick_reply');
    const hasAnyCopyButton = buttons.some(b => b.name === COPY_NATIVE_FLOW);
    const canAddCtaButton = buttons.length < MAX_CTA_BUTTONS && !hasQuickReply;
    const displayText = typeof offer.text === 'string' && offer.text ? offer.text : 'Copy code';
    const copyCode = typeof offer.copy_code === 'string' && offer.copy_code ? offer.copy_code : undefined;
    const offerUrl = typeof offer.url === 'string' && offer.url ? offer.url : undefined;
    if (copyCode) {
        const hasSameCopyCode = buttons.some(b => {
            if (b.name !== COPY_NATIVE_FLOW || !b.buttonParamsJson) {
                return false;
            }
            try {
                return JSON.parse(b.buttonParamsJson)?.copy_code === copyCode;
            }
            catch {
                return false;
            }
        });
        if (hasSameCopyCode) {
            return buildWithoutOfferCard(message, buttons, paramsJson);
        }
        const buttonLabel = displayText.includes(copyCode) ? displayText : `${displayText}: ${copyCode}`;
        if (canAddCtaButton) {
            return buildWithoutOfferCard(message, [
                ...buttons,
                {
                    name: COPY_NATIVE_FLOW,
                    buttonParamsJson: JSON.stringify({ display_text: buttonLabel, copy_code: copyCode })
                }
            ], paramsJson);
        }
        const existingBody = message.body?.text ?? '';
        const nextBody = containsWholeCode(existingBody, copyCode)
            ? undefined
            : existingBody
                ? `${existingBody}\n\n${buttonLabel}`
                : buttonLabel;
        if (hasAnyCopyButton) {
            return buildWithoutOfferCard(message, buttons, paramsJson, nextBody);
        }
        if (nextBody === undefined) {
            return undefined;
        }
        return {
            ...message,
            body: {
                ...message.body,
                text: nextBody
            }
        };
    }
    if (offerUrl) {
        const hasSameUrl = buttons.some(b => {
            if (b.name !== 'cta_url' || !b.buttonParamsJson) {
                return false;
            }
            try {
                return JSON.parse(b.buttonParamsJson)?.url === offerUrl;
            }
            catch {
                return false;
            }
        });
        if (hasSameUrl) {
            return undefined;
        }
        if (canAddCtaButton) {
            return {
                ...message,
                nativeFlowMessage: {
                    ...message.nativeFlowMessage,
                    buttons: [
                        ...buttons,
                        {
                            name: 'cta_url',
                            buttonParamsJson: JSON.stringify({ display_text: displayText, url: offerUrl, merchant_url: offerUrl })
                        }
                    ]
                }
            };
        }
        const existingBody = message.body?.text ?? '';
        if (containsWholeUrl(existingBody, offerUrl)) {
            return undefined;
        }
        const line = `${displayText}: ${offerUrl}`;
        return {
            ...message,
            body: {
                ...message.body,
                text: existingBody ? `${existingBody}\n\n${line}` : line
            }
        };
    }
    return undefined;
};
/**
 * Adapts a `cta_copy` interactive message for one recipient device in a 1:1 send or retry.
 *
 * Primary phones (`device === 0`) get a `limited_time_offer` copy card for a text-only
 * `cta_copy`, or a `documentWithCaptionMessage` wrapper when the message has header media.
 * Linked devices (`device > 0`, e.g. WhatsApp Web) keep a plain `interactiveMessage`.
 * Carousels, non-copy interactive messages, already-wrapped messages, and messages created
 * with `copyButtonFormat: 'interactive'` or `'offer'` are returned untouched.
 */
export const patchInteractiveMessageForDevice = (message, recipientJid) => {
    if (message.deviceSentMessage?.message) {
        const patchedInner = patchInteractiveMessageForDevice(message.deviceSentMessage.message, recipientJid);
        if (patchedInner === message.deviceSentMessage.message) {
            return message;
        }
        return {
            ...message,
            deviceSentMessage: {
                ...message.deviceSentMessage,
                message: patchedInner
            }
        };
    }
    const interactive = message.interactiveMessage;
    if (!interactive || noHybridInteractivePatch.has(interactive)) {
        return message;
    }
    if ((jidDecode(recipientJid)?.device ?? 0) > 0) {
        const forLinked = toLinkedDeviceOfferMessage(interactive);
        return forLinked ? { ...message, interactiveMessage: forLinked } : message;
    }
    if (!hasCopyButton(interactive)) {
        return message;
    }
    const asOffer = toCopyOfferMessage(interactive);
    if (asOffer) {
        return {
            ...message,
            interactiveMessage: asOffer
        };
    }
    const { messageContextInfo, ...inner } = message;
    return {
        documentWithCaptionMessage: { message: inner },
        ...(messageContextInfo ? { messageContextInfo } : {})
    };
};
/**
 * Applies an explicit `copyButtonFormat` (`offer`, `wrapped` or `interactive`) to a built
 * interactive message. `auto` keeps `{ interactiveMessage }`, which 1:1 sends adapt per
 * device with {@link patchInteractiveMessageForDevice}.
 */
export const applyCopyButtonFormat = (interactiveMessage, format = 'auto', logger) => {
    if (!interactiveMessage?.nativeFlowMessage || !hasCopyButton(interactiveMessage)) {
        return { interactiveMessage };
    }
    if (format === 'interactive') {
        noHybridInteractivePatch.add(interactiveMessage);
        return { interactiveMessage };
    }
    if (format === 'offer') {
        const asOffer = toCopyOfferMessage(interactiveMessage);
        if (asOffer) {
            noHybridInteractivePatch.add(asOffer);
            return { interactiveMessage: asOffer };
        }
        logger?.warn('copyButtonFormat "offer" applies only to a text-only cta_copy message without custom messageParamsJson');
        noHybridInteractivePatch.add(interactiveMessage);
        return { interactiveMessage };
    }
    if (format === 'wrapped') {
        if (!hasHeaderMedia(interactiveMessage.header)) {
            logger?.warn('a wrapped text-only cta_copy message is hidden on consumer Android in 1:1 chats from non-enterprise accounts; add header media or use copyButtonFormat "auto" / "offer"');
        }
        return { documentWithCaptionMessage: { message: { interactiveMessage } } };
    }
    return { interactiveMessage };
};
/** Native flow button for a reply button: a quick reply, or the native flow the proto button names */
const replyButtonToNativeFlow = (button) => {
    if (button && 'text' in button && 'id' in button) {
        return { type: 'quick_reply', id: button.id, text: button.text };
    }
    if (button?.nativeFlowInfo?.name) {
        return { name: button.nativeFlowInfo.name, buttonParamsJson: button.nativeFlowInfo.paramsJson ?? '{}' };
    }
    return { type: 'quick_reply', id: button?.buttonId ?? '', text: button?.buttonText?.displayText ?? '' };
};
/** Reply buttons as an interactive message with native flow quick replies, the one form every client renders */
export const replyButtonsToInteractive = (options) => {
    if (!options.buttons.length) {
        throw new HttpError('buttons must not be empty', { statusCode: 400 });
    }
    return {
        header: options.header,
        body: options.body,
        footer: options.footer,
        nativeFlow: { buttons: options.buttons.map(replyButtonToNativeFlow) }
    };
};
