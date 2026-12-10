import { createHmac, timingSafeEqual } from 'node:crypto'
import { ApprovalError } from './errors.js'

export type Decision = 'approve' | 'decline'

/** What a decision token proves once its signature is checked. */
export interface DecisionClaims {
    chatId: string
    /** The owner of the chat, the only person who may use the token. */
    userId: string
    /** The pending question the token answers. */
    requestId: string
    decision: Decision
    expiresAt: Date
    automationId?: string
    runId?: string
}

interface Wire {
    c: string
    u: string
    q: string
    d: 'a' | 'd'
    x: number
    a?: string
    r?: string
}

const VERSION = 'v1'
const MAX_TOKEN_LENGTH = 2048

export const MIN_SECRET_LENGTH = 32

function mac(secret: string, body: string): string {
    return createHmac('sha256', secret).update(`openloops-approvals.${VERSION}.${body}`).digest('base64url')
}

function invalid(): ApprovalError {
    return new ApprovalError('INVALID_TOKEN', 'The decision link is not valid')
}

function isWire(value: unknown): value is Wire {
    if (typeof value !== 'object' || value === null) return false
    const wire = value as Record<string, unknown>
    const optionalText = (key: string) => wire[key] === undefined || typeof wire[key] === 'string'
    return (
        typeof wire.c === 'string' &&
        typeof wire.u === 'string' &&
        typeof wire.q === 'string' &&
        (wire.d === 'a' || wire.d === 'd') &&
        typeof wire.x === 'number' &&
        Number.isFinite(wire.x) &&
        optionalText('a') &&
        optionalText('r')
    )
}

/** Signs a decision with the first secret of the list. */
export function signDecision(claims: DecisionClaims, secret: string): string {
    const wire: Wire = {
        c: claims.chatId,
        u: claims.userId,
        q: claims.requestId,
        d: claims.decision === 'approve' ? 'a' : 'd',
        x: Math.floor(claims.expiresAt.getTime() / 1000),
    }
    if (claims.automationId) wire.a = claims.automationId
    if (claims.runId) wire.r = claims.runId
    const body = Buffer.from(JSON.stringify(wire), 'utf8').toString('base64url')
    return `${VERSION}.${body}.${mac(secret, body)}`
}

/**
 * Checks the signature against every secret (so a rotation does not break the links already sent)
 * and the expiry. Throws an `ApprovalError` with `INVALID_TOKEN` or `EXPIRED`.
 */
export function verifyDecision(token: string, secrets: readonly string[], now = Date.now()): DecisionClaims {
    if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) throw invalid()
    const parts = token.split('.')
    if (parts.length !== 3 || parts[0] !== VERSION) throw invalid()
    const body = parts[1] as string
    const given = Buffer.from(parts[2] as string, 'utf8')
    const signed = secrets.some(secret => {
        const expected = Buffer.from(mac(secret, body), 'utf8')
        return expected.length === given.length && timingSafeEqual(expected, given)
    })
    if (!signed) throw invalid()

    let wire: unknown
    try {
        wire = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    } catch {
        throw invalid()
    }
    if (!isWire(wire)) throw invalid()

    const expiresAt = new Date(wire.x * 1000)
    if (expiresAt.getTime() <= now) {
        throw new ApprovalError('EXPIRED', 'The decision link has expired. Open the chat to answer.')
    }
    return {
        chatId: wire.c,
        userId: wire.u,
        requestId: wire.q,
        decision: wire.d === 'a' ? 'approve' : 'decline',
        expiresAt,
        ...(wire.a ? { automationId: wire.a } : {}),
        ...(wire.r ? { runId: wire.r } : {}),
    }
}
