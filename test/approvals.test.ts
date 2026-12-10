import { Actor } from 'nanosaas/common'
import { syncAutomationRun } from 'openloops/automations'
import { Chat, getChatById } from 'openloops/chats'
import { AgentStatus, type Agent, type AgentRunResult } from 'openloops/core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApprovalError, createApprovals, type ApprovalRequest, type ApprovalsOptions } from '../src/index.js'

// The real openloops entities are used for the chats. Only the two calls that need MongoDB are
// replaced, and the agent is a fake: its `run` stands in for the model calls.
vi.mock('openloops/chats', async importOriginal => ({
    ...(await importOriginal<typeof import('openloops/chats')>()),
    getChatById: vi.fn(),
}))
vi.mock('openloops/automations', async importOriginal => ({
    ...(await importOriginal<typeof import('openloops/automations')>()),
    syncAutomationRun: vi.fn(),
}))

const SECRET = 'a-secret-of-at-least-thirty-two-characters'
const OWNER = '665f1c2b9d3e4a0012345679'
const ORGANIZATION = '665f1c2b9d3e4a0012340000'
const CHAT_ID = '665f1c2b9d3e4a0012345678'
const QUESTION_ID = '665f1c2b9d3e4a00123456a2'
const AUTOMATION_ID = '665f1c2b9d3e4a00123400a1'
const RUN_ID = '665f1c2b9d3e4a00123400b1'
const QUESTION = 'I found 3 draft invoices older than 90 days. Do you confirm that I delete them?'

const owner = Actor.fromClaims({ userId: OWNER })

function chat(options: { status?: AgentStatus; mode?: 'autonomous' | 'interactive'; extra?: { _id: string; role: 'user' | 'assistant'; content: string }[] } = {}) {
    return Chat.fromJSON({
        _id: CHAT_ID,
        ownerId: OWNER,
        organizationId: ORGANIZATION,
        title: 'Invoice cleanup',
        state: { status: options.status ?? AgentStatus.AWAITING_USER_CONFIRMATION, language: 'en' },
        settings: { executionMode: options.mode ?? 'autonomous' },
        messages: [
            { _id: '665f1c2b9d3e4a00123456a1', role: 'user', content: 'Delete the draft invoices older than 90 days', source: 'user' },
            { _id: QUESTION_ID, role: 'assistant', content: QUESTION, source: 'harness', createdAt: new Date('2026-12-01T08:00:00Z') },
            ...(options.extra ?? []),
        ],
    })
}

const finished = chat({
    status: AgentStatus.IDLE,
    extra: [
        { _id: '665f1c2b9d3e4a00123456a3', role: 'user', content: 'Yes, go ahead.' },
        { _id: '665f1c2b9d3e4a00123456a4', role: 'assistant', content: 'Done: 3 draft invoices deleted.' },
    ],
})

function pausedRun(status: 'paused' | 'completed' | 'failed' | 'skipped' = 'paused', withChat = true) {
    return {
        automation: { _id: AUTOMATION_ID, name: 'Weekly invoice cleanup' },
        run: { _id: RUN_ID, chatId: CHAT_ID, status },
        ...(withChat ? { chat: chat() } : {}),
    }
}

function fakeAgent(after: Chat | undefined = finished) {
    return { run: vi.fn<Agent['run']>(async (): Promise<AgentRunResult> => ({ data: after })) }
}

function setup(overrides: Partial<ApprovalsOptions> = {}) {
    const sent: ApprovalRequest[] = []
    const onError = vi.fn()
    const approvals = createApprovals({
        secret: SECRET,
        send: request => {
            sent.push(request)
        },
        links: {
            chat: chatId => `https://app.test/chats/${chatId}`,
            decision: token => `https://app.test/approvals/${token}`,
        },
        onError,
        ...overrides,
    })
    return { approvals, sent, onError }
}

async function pendingRequest(approvals: ReturnType<typeof setup>['approvals'], sent: ApprovalRequest[]) {
    await approvals.onRunFinished(pausedRun())
    const request = sent.at(-1)
    if (!request?.approveToken || !request.declineToken) throw new Error('no confirmation was sent')
    return request as ApprovalRequest & { approveToken: string; declineToken: string }
}

async function refusal(promise: Promise<unknown>): Promise<string | undefined> {
    try {
        await promise
    } catch (error) {
        return error instanceof ApprovalError ? error.code : String(error)
    }
    return undefined
}

beforeEach(() => {
    vi.mocked(getChatById).mockReset().mockResolvedValue(chat().toJSON())
    vi.mocked(syncAutomationRun).mockReset().mockResolvedValue(null)
})

describe('notifications', () => {
    it('tells the owner when an automation run pauses for a confirmation', async () => {
        const { approvals, sent } = setup()
        await approvals.onRunFinished(pausedRun())

        expect(sent).toHaveLength(1)
        const request = sent[0]!
        expect(request).toMatchObject({
            kind: 'confirmation',
            chatId: CHAT_ID,
            userId: OWNER,
            organizationId: ORGANIZATION,
            title: 'Invoice cleanup',
            question: QUESTION,
            language: 'en',
            askedAt: '2026-12-01T08:00:00.000Z',
            automation: { id: AUTOMATION_ID, runId: RUN_ID, name: 'Weekly invoice cleanup' },
            links: { chat: `https://app.test/chats/${CHAT_ID}` },
        })
        expect(request.id).toMatch(/^apr_[\w-]{24}$/)
        expect(request.links.approve).toBe(`https://app.test/approvals/${request.approveToken}`)
        expect(approvals.verify(request.approveToken!)).toMatchObject({ decision: 'approve', userId: OWNER, runId: RUN_ID })
        expect(approvals.verify(request.declineToken!)).toMatchObject({ decision: 'decline', requestId: request.id })
    })

    it('sends a question with a link to the chat and no decision tokens', async () => {
        const { approvals, sent } = setup()
        await approvals.onRunFinished({ ...pausedRun(), chat: chat({ status: AgentStatus.AWAITING_USER_INPUT }) })

        expect(sent[0]).toMatchObject({ kind: 'question', links: { chat: `https://app.test/chats/${CHAT_ID}` } })
        expect(sent[0]?.approveToken).toBeUndefined()
        expect(sent[0]?.links.approve).toBeUndefined()
    })

    it('stays quiet for runs that did not pause', async () => {
        const { approvals, sent } = setup()
        for (const status of ['completed', 'failed', 'skipped'] as const) await approvals.onRunFinished(pausedRun(status))
        await approvals.onRunFinished(pausedRun('paused', false))
        expect(sent).toHaveLength(0)
    })

    it('gives the same id to every notification of one question', async () => {
        const { approvals, sent } = setup()
        await approvals.onRunFinished(pausedRun())
        await approvals.onRunFinished(pausedRun())
        expect(sent[0]?.id).toBe(sent[1]?.id)
        expect(sent[0]?.approveToken).toBeDefined()
    })

    it('notifies after your own runs only when nobody is in the chat', async () => {
        const quiet = setup()
        expect(await quiet.approvals.afterRun({ data: chat({ mode: 'interactive' }) })).toBeUndefined()
        expect(await quiet.approvals.afterRun({ data: chat({ status: AgentStatus.IDLE }) })).toBeUndefined()
        expect(await quiet.approvals.afterRun({ error: 'The run failed' })).toBeUndefined()
        expect((await quiet.approvals.afterRun({ data: chat() }))?.kind).toBe('confirmation')

        const everyone = setup({ notifyInteractive: true })
        expect((await everyone.approvals.afterRun({ data: chat({ mode: 'interactive' }) }))?.chatId).toBe(CHAT_ID)
    })
})

describe('decisions', () => {
    it('approves: continues the chat in its own mode and settles the automation run', async () => {
        const { approvals, sent } = setup()
        const request = await pendingRequest(approvals, sent)
        const agent = fakeAgent()

        const outcome = await approvals.decide({ token: request.approveToken, actor: owner, agent, run: { organizationId: ORGANIZATION } })

        expect(outcome.decision).toBe('approve')
        expect(outcome.result.data?.state?.status).toBe(AgentStatus.IDLE)
        expect(outcome.next).toBeUndefined()
        expect(getChatById).toHaveBeenCalledWith({ id: CHAT_ID, actor: owner })
        expect(agent.run).toHaveBeenCalledOnce()
        expect(agent.run).toHaveBeenCalledWith({
            input: { chatId: CHAT_ID, message: 'Yes, go ahead.' },
            options: { executionMode: 'autonomous' },
            organizationId: ORGANIZATION,
            actor: owner,
        })
        expect(syncAutomationRun).toHaveBeenCalledWith({ runId: RUN_ID })
    })

    it('declines with the words the app chooses', async () => {
        const { approvals, sent } = setup({ answer: (decision, language) => `${decision} (${language})` })
        const request = await pendingRequest(approvals, sent)
        const agent = fakeAgent()

        await approvals.decide({ token: request.declineToken, actor: owner, agent })
        expect(agent.run.mock.calls[0]?.[0].input.message).toBe('decline (en)')
    })

    it('notifies again when the agent stops for another decision', async () => {
        const { approvals, sent } = setup()
        const request = await pendingRequest(approvals, sent)
        const pausedAgain = chat({
            extra: [
                { _id: '665f1c2b9d3e4a00123456a3', role: 'user', content: 'Yes, go ahead.' },
                { _id: '665f1c2b9d3e4a00123456a5', role: 'assistant', content: 'May I also e-mail the 3 customers?' },
            ],
        })

        const outcome = await approvals.decide({ token: request.approveToken, actor: owner, agent: fakeAgent(pausedAgain) })

        expect(sent).toHaveLength(2)
        expect(outcome.next).toBe(sent[1])
        expect(outcome.next?.id).not.toBe(request.id)
        expect(outcome.next?.question).toBe('May I also e-mail the 3 customers?')
        expect(approvals.verify(outcome.next!.approveToken!).runId).toBe(RUN_ID)
    })

    it('refuses a token used by another person', async () => {
        const { approvals, sent } = setup()
        const request = await pendingRequest(approvals, sent)
        const agent = fakeAgent()

        const intruder = Actor.fromClaims({ userId: '665f1c2b9d3e4a00123499ff' })
        expect(await refusal(approvals.decide({ token: request.approveToken, actor: intruder, agent }))).toBe('WRONG_USER')
        expect(getChatById).not.toHaveBeenCalled()
        expect(agent.run).not.toHaveBeenCalled()
    })

    it('never starts a new chat when the chat is gone', async () => {
        const { approvals, sent } = setup()
        const request = await pendingRequest(approvals, sent)
        const agent = fakeAgent()
        vi.mocked(getChatById).mockResolvedValue(null)

        expect(await refusal(approvals.decide({ token: request.approveToken, actor: owner, agent }))).toBe('CHAT_NOT_FOUND')
        expect(agent.run).not.toHaveBeenCalled()
    })

    it('refuses a decision the chat no longer waits for', async () => {
        const { approvals, sent } = setup()
        const request = await pendingRequest(approvals, sent)
        const agent = fakeAgent()

        vi.mocked(getChatById).mockResolvedValue(finished.toJSON())
        expect(await refusal(approvals.decide({ token: request.approveToken, actor: owner, agent }))).toBe('NOT_WAITING')

        const newerQuestion = chat({ extra: [{ _id: '665f1c2b9d3e4a00123456b9', role: 'assistant', content: 'Delete 5 invoices instead?' }] })
        vi.mocked(getChatById).mockResolvedValue(newerQuestion.toJSON())
        expect(await refusal(approvals.decide({ token: request.approveToken, actor: owner, agent }))).toBe('NOT_WAITING')
        expect(agent.run).not.toHaveBeenCalled()
    })

    it('takes one decision per request, even with both links', async () => {
        const { approvals, sent } = setup()
        const request = await pendingRequest(approvals, sent)
        const agent = fakeAgent()

        await approvals.decide({ token: request.approveToken, actor: owner, agent })
        expect(await refusal(approvals.decide({ token: request.declineToken, actor: owner, agent }))).toBe('ALREADY_USED')
        expect(agent.run).toHaveBeenCalledOnce()
    })

    it('uses the claim store it is given', async () => {
        const claim = vi.fn(async () => false)
        const { approvals, sent } = setup({ claim })
        const request = await pendingRequest(approvals, sent)

        expect(await refusal(approvals.decide({ token: request.approveToken, actor: owner, agent: fakeAgent() }))).toBe('ALREADY_USED')
        expect(claim).toHaveBeenCalledWith(request.id, new Date(Math.floor(Date.parse(request.expiresAt) / 1000) * 1000))
    })

    it('reports a failed sync without undoing the decision', async () => {
        const { approvals, sent, onError } = setup()
        const request = await pendingRequest(approvals, sent)
        vi.mocked(syncAutomationRun).mockRejectedValue(new Error('database unavailable'))

        const outcome = await approvals.decide({ token: request.approveToken, actor: owner, agent: fakeAgent() })
        expect(outcome.decision).toBe('approve')
        expect(onError).toHaveBeenCalledWith(expect.any(Error), { stage: 'sync', chatId: CHAT_ID })
    })
})

describe('options', () => {
    it('refuses weak secrets and bad settings', () => {
        const send = () => {}
        expect(() => createApprovals({ secret: 'short', send })).toThrow(TypeError)
        expect(() => createApprovals({ secret: [SECRET, 'short'], send })).toThrow(TypeError)
        expect(() => createApprovals({ secret: [], send })).toThrow(TypeError)
        expect(() => createApprovals({ secret: SECRET, send, ttlMs: 0 })).toThrow(TypeError)
    })
})
