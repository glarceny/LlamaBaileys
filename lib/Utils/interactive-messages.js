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
 * Native flow name WA Web derives from a message (WAWebE2EProtoUtils.getBizNativeFlowName):
 * the flow of the first native flow button, or `mixed` for an interactive message without buttons.
 */
export const getNativeFlowName = (content) => {
    const interactive = content?.interactiveMessage;
    const buttons = interactive?.nativeFlowMessage?.buttons;
    if (buttons?.length) {
        return nativeFlowByButtonName(buttons[0].name);
    }
    const legacyButtons = content?.buttonsMessage?.buttons;
    if (legacyButtons?.length === 1 && legacyButtons[0].nativeFlowInfo?.name) {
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
        return hostedBizNode({ tag: 'list', attrs: { type: 'product_list', v: '2' } });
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
                    content: [{ tag: 'native_flow', attrs: { name: nativeFlowName } }]
                }
            ]
        };
    }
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
