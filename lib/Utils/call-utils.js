/**
 * Carries what the offer knew onto a later event of the same call. WhatsApp often sends
 * `timeout`/`terminate` without repeating the offer metadata, but the event keeps it.
 */
export const mergeCallEvent = (call, existingCall) => {
    if (!existingCall) {
        return call;
    }
    call.isVideo = existingCall.isVideo;
    call.isGroup = existingCall.isGroup;
    call.callerPn = call.callerPn || existingCall.callerPn;
    if (existingCall.groupJid) {
        call.groupJid = existingCall.groupJid;
    }
    return call;
};
