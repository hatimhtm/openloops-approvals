/**
 * Why a decision was refused.
 *
 * - `INVALID_TOKEN`: the token is malformed or its signature does not match any secret.
 * - `EXPIRED`: the token is older than `ttlMs`. The person can still answer in the chat.
 * - `WRONG_USER`: the actor is not the person the request was sent to.
 * - `CHAT_NOT_FOUND`: the chat was deleted, or the actor cannot see it.
 * - `NOT_WAITING`: the chat no longer waits for this question: someone answered it, or the agent moved on.
 * - `ALREADY_USED`: a decision was already taken for this request.
 */
export type ApprovalErrorCode =
    | 'INVALID_TOKEN'
    | 'EXPIRED'
    | 'WRONG_USER'
    | 'CHAT_NOT_FOUND'
    | 'NOT_WAITING'
    | 'ALREADY_USED'

export class ApprovalError extends Error {
    readonly code: ApprovalErrorCode

    constructor(code: ApprovalErrorCode, message: string) {
        super(message)
        this.name = 'ApprovalError'
        this.code = code
    }
}
