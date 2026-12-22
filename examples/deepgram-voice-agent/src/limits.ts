// Bounds the service and the call clients share. Constants only, and no
// imports: the call clients load this file, and they run without the SDK
// built (test/call.test.ts checks what they load).

/**
 * The longest conversation id the service takes, in characters: the turn's
 * reference is the id, a colon and the turn number (three digits at most,
 * under the 600-message bound), and the API takes a `turn_ref` of 128 at
 * most. src/server.ts checks this against the SDK's `MAX_TURN_REF_CHARS`
 * when it loads.
 */
export const MAX_CONVERSATION_ID_CHARS = 124;

/** A conversation id the service takes: 1 to `MAX_CONVERSATION_ID_CHARS` of A-Z a-z 0-9 . _ -. A UUID always fits. */
export const CONVERSATION_ID = new RegExp(`^[A-Za-z0-9._-]{1,${MAX_CONVERSATION_ID_CHARS}}$`);
