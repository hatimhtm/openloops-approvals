import type { ActorLike } from 'nanosaas/common'
import { createAutomationRunner } from 'openloops/automations'
import { Agent } from 'openloops/core'
import { AgiLoop } from 'openloops/loops'
import { fetchUrlTool } from 'openloops/tools'
import { createApprovals, webhookChannel } from 'openloops-approvals'

const agentOptions = () => ({ loop: new AgiLoop(), tools: [fetchUrlTool] })

const approvals = createApprovals({
    secret: process.env.APPROVALS_SECRET!,
    links: {
        chat: chatId => `https://app.example.com/chats/${chatId}`,
        decision: token => `https://app.example.com/approvals/${token}`,
    },
    send: webhookChannel({ url: 'https://hooks.example.com/agents', secret: process.env.WEBHOOK_SECRET! }),
})

// An automation that pauses now tells its owner, with approve and decline links.
createAutomationRunner({ agent: agentOptions, onRunFinished: approvals.onRunFinished }).start()

// POST /approvals/:token, with the person signed in.
export function decide(token: string, actor: ActorLike) {
    return approvals.decide({ token, actor, agent: new Agent(agentOptions()) })
}
