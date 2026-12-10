import { createHmac, randomBytes } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { webhookChannel, type ApprovalRequest } from '../src/index.js'

const key = randomBytes(32)
const SECRET = `whsec_${key.toString('base64')}`
const OLD_KEY = randomBytes(32)
const OLD_SECRET = `whsec_${OLD_KEY.toString('base64')}`

const request: ApprovalRequest = {
    id: 'apr_0123456789abcdefghijklmn',
    kind: 'confirmation',
    chatId: 'chat-1',
    userId: 'user-1',
    organizationId: 'org-1',
    question: 'Do you confirm that I delete 3 draft invoices?',
    askedAt: '2026-12-01T08:00:00.000Z',
    expiresAt: '2026-12-02T08:00:00.000Z',
    approveToken: 'v1.a.b',
    declineToken: 'v1.c.d',
    links: { approve: 'https://app.test/approvals/v1.a.b' },
}

function fakeFetch(status = 204) {
    return vi.fn<typeof fetch>(async () => new Response(null, { status }))
}

function sentOf(fetchMock: ReturnType<typeof fakeFetch>) {
    const [url, init] = fetchMock.mock.calls[0]!
    return { url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) }
}

// What a Standard Webhooks receiver computes.
function expected(secretKey: Buffer, id: string, timestamp: string, body: string) {
    return `v1,${createHmac('sha256', secretKey).update(`${id}.${timestamp}.${body}`).digest('base64')}`
}

describe('webhookChannel', () => {
    it('posts the request signed the Standard Webhooks way', async () => {
        const fetchMock = fakeFetch()
        await webhookChannel({ url: 'https://hooks.test/agents', secret: SECRET, fetch: fetchMock })(request)

        const sent = sentOf(fetchMock)
        expect(sent.url).toBe('https://hooks.test/agents')
        expect(JSON.parse(sent.body)).toEqual(request)
        expect(sent.headers['webhook-id']).toBe(request.id)
        expect(Math.abs(Number(sent.headers['webhook-timestamp']) - Date.now() / 1000)).toBeLessThan(5)
        expect(sent.headers['webhook-signature']).toBe(expected(key, request.id, sent.headers['webhook-timestamp']!, sent.body))
    })

    it('signs with every secret during a rotation', async () => {
        const fetchMock = fakeFetch()
        await webhookChannel({ url: 'https://hooks.test/agents', secret: [SECRET, OLD_SECRET], fetch: fetchMock })(request)

        const { headers, body } = sentOf(fetchMock)
        const timestamp = headers['webhook-timestamp']!
        expect(headers['webhook-signature']).toBe(`${expected(key, request.id, timestamp, body)} ${expected(OLD_KEY, request.id, timestamp, body)}`)
    })

    it('routes each organization to its own endpoint', async () => {
        const endpoints = new Map([['org-1', 'https://org-one.test/hook']])
        const fetchMock = fakeFetch()
        const send = webhookChannel({ url: r => endpoints.get(r.organizationId ?? ''), secret: SECRET, fetch: fetchMock })

        await send(request)
        await send({ ...request, organizationId: 'org-without-endpoint' })

        expect(fetchMock).toHaveBeenCalledOnce()
        expect(sentOf(fetchMock).url).toBe('https://org-one.test/hook')
    })

    it('fails on an error status without printing the path of the URL', async () => {
        const send = webhookChannel({ url: 'https://hooks.test/services/T0/B0/secret-part', secret: SECRET, fetch: fakeFetch(500) })
        const error = await send(request).catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toContain('hooks.test answered 500')
        expect((error as Error).message).not.toContain('secret-part')
    })

    it('refuses plain http and secrets that are not Standard Webhooks secrets', async () => {
        const fetchMock = fakeFetch()
        await expect(webhookChannel({ url: 'http://hooks.test/agents', secret: SECRET, fetch: fetchMock })(request)).rejects.toThrow('https only')
        expect(fetchMock).not.toHaveBeenCalled()
        expect(() => webhookChannel({ url: 'https://hooks.test', secret: 'plain-text-secret' })).toThrow(TypeError)
        expect(() => webhookChannel({ url: 'https://hooks.test', secret: 'whsec_c2hvcnQ=' })).toThrow(TypeError)
    })
})
