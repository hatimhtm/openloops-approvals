import { createHash } from 'node:crypto'
import { reportError, type ActorLike } from 'nanosaas/common'
import { syncAutomationRun, type AutomationRunFinished } from 'openloops/automations'
import { getChatById } from 'openloops/chats'
import type { Agent, AgentRunResult } from 'openloops/core'
import { ApprovalError } from './errors.js'
import { MIN_SECRET_LENGTH, signDecision, verifyDecision, type Decision, type DecisionClaims } from './tokens.js'

/** `confirmation`: the agent waits for a yes or a no. `question`: it asked something only the person can answer. */
export type ApprovalKind = 'confirmation' | 'question'

/** What `send` receives. It is plain JSON, so it can be posted, queued or stored as it is. */
export interface ApprovalRequest {
    /** The same for every notification of one pending question: use it to drop duplicates. */
    id: string
    kind: ApprovalKind
    chatId: string
    /** The owner of the chat: the person who has to answer. */
    userId: string
    /** The organization of the chat, to route the request to the right tenant. */
    organizationId?: string
    title?: string
    /** What the agent asked, as it is written in the chat. */
    question: string
    /** Two letter code of the language of the conversation. */
    language?: string
    /** Set when the chat belongs to a run of an automation. */
    automation?: { id: string; runId: string; name?: string }
    askedAt: string
    /** When the decision tokens stop working. The chat link does not expire. */
    expiresAt: string
    /** Signed one-time tokens, only for confirmations. */
    approveToken?: string
    declineToken?: string
    /** Built with the `links` option. */
    links: { chat?: string; approve?: string; decline?: string }
}

export interface ErrorContext {
    stage: 'notify' | 'sync'
    chatId: string
}

export interface ApprovalsOptions {
    /** Signs the decision tokens. 32 characters or more. A list rotates them: the first signs, every one verifies. */
    secret: string | readonly string[]
    /** Delivers a request to the person: e-mail, push, a chat app, or `webhookChannel()`. */
    send: (request: ApprovalRequest) => void | Promise<void>
    /** How long the decision tokens work, in milliseconds. Default 24 hours. */
    ttlMs?: number
    /** Builds the links of a request in your app. */
    links?: {
        chat?: (chatId: string) => string
        decision?: (token: string) => string
    }
    /** Also notify interactive chats. By default only autonomous chats and automations notify, because in an interactive chat the person is already there. */
    notifyInteractive?: boolean
    /** The message that carries the decision to the agent. Default: `Yes, go ahead.` and `No, do not do it.` */
    answer?: (decision: Decision, language: string | undefined) => string
    /** Takes a request once. Return `false` if it was already taken. The default keeps them in memory, so it guards one process only. */
    claim?: (requestId: string, expiresAt: Date) => boolean | Promise<boolean>
    /** Errors that must not undo a decision that was already applied. Default: the error reporter of nanosaas. */
    onError?: (error: unknown, context: ErrorContext) => void | Promise<void>
}

type RunProps = Parameters<Agent['run']>[0]

export interface DecideParams {
    token: string
    /** The person deciding. It must be the owner of the chat. */
    actor: ActorLike
    /** A new agent built with the same options as the one that ran the chat, so the pending tools exist. */
    agent: Pick<Agent, 'run'>
    /** More options for the run that continues the chat, such as `trustedMcps` or `usageLimit`. */
    run?: Omit<RunProps, 'input' | 'actor'>
}

export interface DecideResult {
    decision: Decision
    chatId: string
    /** What `agent.run` returned. */
    result: AgentRunResult
    /** Set when the agent stopped again for the person and they were notified. */
    next?: ApprovalRequest
}

export interface Approvals {
    /** Pass it to `createAutomationRunner({ onRunFinished })`. It notifies the owner of every paused run. */
    onRunFinished: (event: AutomationRunFinished) => Promise<void>
    /** Call it with the result of your own `agent.run`. It notifies when the chat waits for the person. */
    afterRun: (result: AgentRunResult) => Promise<ApprovalRequest | undefined>
    /** Checks a token without using it, for a page that shows the question before the person decides. */
    verify: (token: string) => DecisionClaims
    /** Applies a decision: checks the token, the person and the chat, then continues the chat with the answer. */
    decide: (params: DecideParams) => Promise<DecideResult>
}

interface MessageLike {
    _id?: unknown
    role?: string | undefined
    content?: string | undefined
    createdAt?: unknown
}

interface ChatLike {
    _id?: unknown
    ownerId?: unknown
    organizationId?: unknown
    title?: string | undefined
    state?: { status?: string | undefined; language?: string | undefined } | undefined
    settings?: { executionMode?: string | undefined } | undefined
    messages?: readonly MessageLike[] | undefined
}

type AutomationRef = NonNullable<ApprovalRequest['automation']>

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000
const CONFIRMATION = 'awaiting_user_confirmation'
const QUESTION = 'awaiting_user_input'

const defaultAnswer = (decision: Decision) => (decision === 'approve' ? 'Yes, go ahead.' : 'No, do not do it.')

function idOf(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined
    const text = String(value)
    return text ? text : undefined
}

function sha256(text: string): string {
    return createHash('sha256').update(text).digest('base64url')
}

function kindOf(chat: ChatLike): ApprovalKind | undefined {
    const status = chat.state?.status
    if (status === CONFIRMATION) return 'confirmation'
    if (status === QUESTION) return 'question'
    return undefined
}

function pendingMessage(chat: ChatLike): MessageLike | undefined {
    const messages = chat.messages ?? []
    for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index]
        if (message?.role === 'assistant' && message.content) return message
    }
    return undefined
}

/** One id per pending question: the chat and the message that asked it. */
function requestIdOf(chatId: string, message: MessageLike): string {
    const messageKey = idOf(message._id) ?? `content:${sha256(message.content ?? '')}`
    return `apr_${sha256(`${chatId}.${messageKey}`).slice(0, 24)}`
}

function isoOf(value: unknown, fallback: number): string {
    const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : undefined
    return date && !Number.isNaN(date.getTime()) ? date.toISOString() : new Date(fallback).toISOString()
}

function memoryClaims() {
    const taken = new Map<string, number>()
    return (requestId: string, expiresAt: Date): boolean => {
        const now = Date.now()
        if (taken.size > 1000) for (const [key, until] of taken) if (until <= now) taken.delete(key)
        const until = taken.get(requestId)
        if (until !== undefined && until > now) return false
        taken.set(requestId, expiresAt.getTime())
        return true
    }
}

export function createApprovals(options: ApprovalsOptions): Approvals {
    const secrets = typeof options.secret === 'string' ? [options.secret] : [...options.secret]
    if (!secrets.length || secrets.some(secret => typeof secret !== 'string' || secret.length < MIN_SECRET_LENGTH)) {
        throw new TypeError(`openloops-approvals: every secret needs ${MIN_SECRET_LENGTH} characters or more`)
    }
    if (typeof options.send !== 'function') throw new TypeError('openloops-approvals: send must be a function')
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new TypeError('openloops-approvals: ttlMs must be a positive number')

    const signingSecret = secrets[0] as string
    const answer = options.answer ?? defaultAnswer
    const claim = options.claim ?? memoryClaims()
    const onError =
        options.onError ??
        (async (error: unknown, context: ErrorContext) => {
            await reportError(error instanceof Error ? error : String(error), { source: 'openloops-approvals', ...context })
        })

    function buildRequest(chat: ChatLike, automation?: AutomationRef): ApprovalRequest | undefined {
        const kind = kindOf(chat)
        const chatId = idOf(chat._id)
        const userId = idOf(chat.ownerId)
        const message = pendingMessage(chat)
        if (!kind || !chatId || !userId || !message?.content) return undefined

        const now = Date.now()
        const expiresAt = new Date(now + ttlMs)
        const requestId = requestIdOf(chatId, message)
        const request: ApprovalRequest = {
            id: requestId,
            kind,
            chatId,
            userId,
            question: message.content,
            askedAt: isoOf(message.createdAt, now),
            expiresAt: expiresAt.toISOString(),
            links: {},
        }
        const organizationId = idOf(chat.organizationId)
        if (organizationId) request.organizationId = organizationId
        if (chat.title) request.title = chat.title
        if (chat.state?.language) request.language = chat.state.language
        if (automation) request.automation = automation

        const chatLink = options.links?.chat?.(chatId)
        if (chatLink) request.links.chat = chatLink
        if (kind === 'confirmation') {
            const sign = (decision: Decision) =>
                signDecision(
                    {
                        chatId,
                        userId,
                        requestId,
                        decision,
                        expiresAt,
                        ...(automation ? { automationId: automation.id, runId: automation.runId } : {}),
                    },
                    signingSecret,
                )
            request.approveToken = sign('approve')
            request.declineToken = sign('decline')
            const decisionLink = options.links?.decision
            if (decisionLink) {
                request.links.approve = decisionLink(request.approveToken)
                request.links.decline = decisionLink(request.declineToken)
            }
        }
        return request
    }

    async function notify(chat: ChatLike, automation?: AutomationRef): Promise<ApprovalRequest | undefined> {
        const request = buildRequest(chat, automation)
        if (!request) return undefined
        await options.send(request)
        return request
    }

    const onRunFinished: Approvals['onRunFinished'] = async ({ automation, run, chat }) => {
        if (run.status !== 'paused' || !chat) return
        const id = idOf(automation._id)
        const runId = idOf(run._id)
        const ref = id && runId ? { id, runId, ...(automation.name ? { name: automation.name } : {}) } : undefined
        await notify(chat, ref)
    }

    const afterRun: Approvals['afterRun'] = async result => {
        const chat = result.data
        if (!chat) return undefined
        if (!options.notifyInteractive && chat.settings?.executionMode !== 'autonomous') return undefined
        return notify(chat)
    }

    const verify: Approvals['verify'] = token => verifyDecision(token, secrets)

    const decide: Approvals['decide'] = async ({ token, actor, agent, run }) => {
        const claims = verify(token)
        if (!actor?.userId || actor.userId !== claims.userId) {
            throw new ApprovalError('WRONG_USER', 'This decision belongs to another person')
        }

        const chat: ChatLike | null = await getChatById({ id: claims.chatId, actor })
        if (!chat) throw new ApprovalError('CHAT_NOT_FOUND', 'The chat of this decision no longer exists')

        const message = pendingMessage(chat)
        if (kindOf(chat) !== 'confirmation' || !message || requestIdOf(claims.chatId, message) !== claims.requestId) {
            throw new ApprovalError('NOT_WAITING', 'The agent is no longer waiting for this decision')
        }
        if (!(await claim(claims.requestId, claims.expiresAt))) {
            throw new ApprovalError('ALREADY_USED', 'A decision was already taken for this request')
        }

        const executionMode = chat.settings?.executionMode === 'autonomous' ? 'autonomous' : 'interactive'
        const result = await agent.run({
            ...run,
            options: { executionMode, ...run?.options },
            input: { chatId: claims.chatId, message: answer(claims.decision, chat.state?.language) },
            actor,
        })

        if (claims.runId) {
            try {
                await syncAutomationRun({ runId: claims.runId })
            } catch (error) {
                await onError(error, { stage: 'sync', chatId: claims.chatId })
            }
        }

        let next: ApprovalRequest | undefined
        const continued = result.data
        if (continued && (options.notifyInteractive || continued.settings?.executionMode === 'autonomous')) {
            const automation = claims.automationId && claims.runId ? { id: claims.automationId, runId: claims.runId } : undefined
            try {
                next = await notify(continued, automation)
            } catch (error) {
                await onError(error, { stage: 'notify', chatId: claims.chatId })
            }
        }
        return { decision: claims.decision, chatId: claims.chatId, result, ...(next ? { next } : {}) }
    }

    return { onRunFinished, afterRun, verify, decide }
}
