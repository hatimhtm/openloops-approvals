import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ApprovalError } from '../src/errors.js'
import { signDecision, verifyDecision, type DecisionClaims } from '../src/tokens.js'

const SECRET = 'a-secret-of-at-least-thirty-two-characters'
const OLD_SECRET = 'the-previous-secret-still-thirty-two-chars'

const claims: DecisionClaims = {
    chatId: 'chat-1',
    userId: 'user-1',
    requestId: 'apr_abc',
    decision: 'approve',
    expiresAt: new Date('2030-01-01T00:00:00Z'),
    automationId: 'automation-1',
    runId: 'run-1',
}

function codeOf(fn: () => unknown): string | undefined {
    try {
        fn()
    } catch (error) {
        return error instanceof ApprovalError ? error.code : 'not an ApprovalError'
    }
    return undefined
}

describe('decision tokens', () => {
    it('round-trips every claim', () => {
        const token = signDecision(claims, SECRET)
        expect(verifyDecision(token, [SECRET], Date.parse('2029-01-01'))).toEqual(claims)
    })

    it('rejects a token whose content was changed', () => {
        const [version, , signature] = signDecision(claims, SECRET).split('.')
        const forged = Buffer.from(JSON.stringify({ c: 'chat-1', u: 'user-2', q: 'apr_abc', d: 'a', x: 1893456000 })).toString('base64url')
        expect(codeOf(() => verifyDecision(`${version}.${forged}.${signature}`, [SECRET], 0))).toBe('INVALID_TOKEN')
    })

    it('rejects a token signed with another secret', () => {
        const token = signDecision(claims, OLD_SECRET)
        expect(codeOf(() => verifyDecision(token, [SECRET], 0))).toBe('INVALID_TOKEN')
    })

    it('keeps the links already sent working during a rotation', () => {
        const token = signDecision(claims, OLD_SECRET)
        expect(verifyDecision(token, [SECRET, OLD_SECRET], 0).decision).toBe('approve')
    })

    it('refuses an expired token', () => {
        const token = signDecision(claims, SECRET)
        expect(codeOf(() => verifyDecision(token, [SECRET], claims.expiresAt.getTime()))).toBe('EXPIRED')
    })

    it('refuses malformed tokens', () => {
        // A correct signature over a body that is not a token.
        const body = Buffer.from('not json').toString('base64url')
        const signature = createHmac('sha256', SECRET).update(`openloops-approvals.v1.${body}`).digest('base64url')
        const signedGarbage = `v1.${body}.${signature}`
        for (const token of ['', 'v1', 'v2.a.b', 'v1.a.b.c', 'x'.repeat(5000), signedGarbage]) {
            expect(codeOf(() => verifyDecision(token, [SECRET], 0))).toBe('INVALID_TOKEN')
        }
    })
})
