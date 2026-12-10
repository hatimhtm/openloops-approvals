import { createHmac } from 'node:crypto'
import type { ApprovalRequest } from './approvals.js'

export interface WebhookChannelOptions {
    /** Where to post. A function gives each organization its own endpoint: return `undefined` to skip a request. */
    url: string | ((request: ApprovalRequest) => string | undefined | Promise<string | undefined>)
    /** A Standard Webhooks secret: `whsec_` followed by base64. During a rotation give both: each one signs. */
    secret: string | readonly string[]
    /** Default: 10 seconds. */
    timeoutMs?: number
    /** Default: the global `fetch`. */
    fetch?: typeof fetch
}

function keyOf(secret: string): Buffer {
    const key = typeof secret === 'string' && secret.startsWith('whsec_') ? Buffer.from(secret.slice(6), 'base64') : undefined
    if (!key || key.length < 24) {
        throw new TypeError('openloops-approvals: a webhook secret is `whsec_` followed by 24 or more base64 encoded bytes')
    }
    return key
}

/**
 * A `send` function that posts each request as JSON, signed as the Standard Webhooks spec
 * describes (`webhook-id`, `webhook-timestamp` and `webhook-signature` headers), so the receiver
 * can check it with any Standard Webhooks library. `webhook-id` is the id of the request, so a
 * notification sent twice for the same question can be dropped by the receiver.
 */
export function webhookChannel(options: WebhookChannelOptions): (request: ApprovalRequest) => Promise<void> {
    const keys = (typeof options.secret === 'string' ? [options.secret] : [...options.secret]).map(keyOf)
    if (!keys.length) throw new TypeError('openloops-approvals: webhookChannel needs a secret')
    const timeoutMs = options.timeoutMs ?? 10_000

    return async request => {
        const target = typeof options.url === 'function' ? await options.url(request) : options.url
        if (!target) return
        const url = new URL(target)
        if (url.protocol !== 'https:') throw new Error(`openloops-approvals: webhooks are sent over https only, not to ${url.protocol}`)

        const body = JSON.stringify(request)
        const timestamp = String(Math.floor(Date.now() / 1000))
        const signature = keys
            .map(key => `v1,${createHmac('sha256', key).update(`${request.id}.${timestamp}.${body}`).digest('base64')}`)
            .join(' ')

        const response = await (options.fetch ?? fetch)(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'webhook-id': request.id,
                'webhook-timestamp': timestamp,
                'webhook-signature': signature,
            },
            body,
            signal: AbortSignal.timeout(timeoutMs),
        })
        // The host only: the path of a webhook URL often holds a secret.
        if (!response.ok) throw new Error(`openloops-approvals: the webhook at ${url.host} answered ${response.status}`)
    }
}
