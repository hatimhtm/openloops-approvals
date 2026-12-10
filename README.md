# openloops-approvals

[![npm version](https://img.shields.io/npm/v/openloops-approvals.svg)](https://www.npmjs.com/package/openloops-approvals)
[![CI](https://github.com/hatimhtm/openloops-approvals/actions/workflows/ci.yml/badge.svg)](https://github.com/hatimhtm/openloops-approvals/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/openloops-approvals.svg)](LICENSE)

Every version is published from GitHub Actions with npm provenance, so its npm page links to the commit and the workflow run that built it.

Approve or decline what a paused [openloops](https://github.com/jbarcosdev/openloops) agent is waiting for, from outside the chat. When an automation or another autonomous run stops for a person, its owner gets a notification with approve and decline links. The links are signed, tied to that one question and good for one decision. The decision goes back into the chat as the person's answer, so the harness applies it with its own confirmation flow.

## Why

An agent that works with nobody in the chat still stops when it needs a person: a destructive tool, an MCP server that was never approved, or a question the automatic evaluator cannot answer. openloops pauses the run, leaves the chat in `awaiting_user_confirmation` or `awaiting_user_input`, and waits for the owner to open the chat. While an automation waits, its next scheduled runs are skipped. The runner gives you `onRunFinished` and leaves the notification to you.

In a SaaS that means one more piece every team writes again: find who must answer, tell them where they already are (e-mail, Slack, their own systems), and turn a click into an answer the agent accepts, without letting a forwarded link, an old link or a second click approve something nobody saw. This package is that piece, built on the parts openloops already has.

## Install

```bash
npm install openloops-approvals openloops nanosaas
```

Requires Node.js 22 or later and `openloops` 0.27 or later. `openloops` and `nanosaas` are peer dependencies, as in any openloops backend.

## Quick start

Build the agent options in one place: the decision continues the chat with a new `Agent`, and it needs the same tools as the agent that asked.

```typescript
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
```

For your own autonomous runs, outside the runner, pass the result on:

```typescript
const result = await agent.run({ input, options: { executionMode: 'autonomous' }, actor })
await approvals.afterRun(result)
```

Mail and chat apps open links by themselves to build a preview. Let the decision link open a page that shows the question (`approvals.verify(token)` reads a token without using it) and send the decision from that page with a POST.

## What `decide` checks

1. The signature and the expiry of the token.
2. That `actor` is the owner of the chat, the person the request was sent to.
3. That the chat still exists for that actor (it is read with `getChatById`, in the actor's scope). A missing chat is an error: `agent.run` would start a new one.
4. That the chat still waits for a confirmation and that its last question is the one the token was made for.
5. That no decision was taken for this question yet, with the approve link or the decline link.

Then it runs the agent with the answer as the person's next message, in the chat's own mode (an automation's chat goes on autonomously). If the chat belongs to an automation run, it calls `syncAutomationRun`, so a run whose chat finished is settled at once instead of on the runner's next pass. If the agent stops again for the person, they get a new request, returned as `next`.

A refusal throws an `ApprovalError` whose `code` is one of:

| Code | Meaning |
| --- | --- |
| `INVALID_TOKEN` | The token is malformed or its signature matches no secret. |
| `EXPIRED` | The token is older than `ttlMs`. The person can still answer in the chat. |
| `WRONG_USER` | The actor is not the owner of the chat. |
| `CHAT_NOT_FOUND` | The chat was deleted, or the actor cannot see it. |
| `NOT_WAITING` | Someone already answered, or the agent asked something else since. |
| `ALREADY_USED` | A decision was already taken for this question. |

## Options

`createApprovals(options)`:

| Option | Default | What it does |
| --- | --- | --- |
| `secret` | required | Signs the decision tokens, 32 characters or more. A list rotates them: the first signs, every one verifies, so links already sent keep working. |
| `send` | required | `(request) => void \| Promise<void>`. Delivers a request: e-mail, push, a chat app, or `webhookChannel()`. |
| `ttlMs` | 24 hours | How long the decision tokens work. |
| `links.chat` | none | `(chatId) => url`. The page of the chat in your app. Sent with every request. |
| `links.decision` | none | `(token) => url`. The page that applies a decision. Used for `links.approve` and `links.decline`. |
| `notifyInteractive` | `false` | Also notify interactive chats from `afterRun`. By default only autonomous chats notify, because in an interactive chat the person is already there. |
| `answer` | `Yes, go ahead.` / `No, do not do it.` | `(decision, language) => string`. The message that carries the decision into the chat. `language` is the two letter code of the conversation. |
| `claim` | in memory | `(requestId, expiresAt) => boolean \| Promise<boolean>`. Takes a request once and returns `false` if it was already taken. The default guards one process. |
| `onError` | the nanosaas error reporter | Errors that must not undo a decision already applied: a failed notification of the next question, a failed `syncAutomationRun`. |

`decide({ token, actor, agent, run })`: `agent` is a new `Agent` (anything with its `run` method), and `run` adds options to the run that continues the chat, such as `trustedMcps`, `organizationId` or `usageLimit`.

`webhookChannel(options)`:

| Option | Default | What it does |
| --- | --- | --- |
| `url` | required | A URL, or `(request) => url \| undefined` to give each organization its own endpoint. `undefined` skips the request. Only `https:` is accepted. |
| `secret` | required | A Standard Webhooks secret: `whsec_` and base64. A list signs with each one, for a rotation. |
| `timeoutMs` | 10 seconds | Time limit of the request. |
| `fetch` | global `fetch` | For tests or a custom agent. |

The body is the request as JSON, with the `webhook-id`, `webhook-timestamp` and `webhook-signature` headers of the [Standard Webhooks](https://www.standardwebhooks.com) spec, so the receiver can check it with any Standard Webhooks library. `webhook-id` is the id of the request: two notifications of the same question have the same id. The body holds the decision links, so send it only to endpoints the organization registered itself.

## The request

```json
{
  "id": "apr_Qm8u3tVd0lX2kY7a1BcD9eFg",
  "kind": "confirmation",
  "chatId": "665f1c2b9d3e4a0012345678",
  "userId": "665f1c2b9d3e4a0012345679",
  "organizationId": "665f1c2b9d3e4a0012340000",
  "title": "Invoice cleanup",
  "question": "I found 3 draft invoices older than 90 days. Do you confirm that I delete them?",
  "language": "en",
  "automation": { "id": "665f1c2b9d3e4a00123400a1", "runId": "665f1c2b9d3e4a00123400b1", "name": "Weekly invoice cleanup" },
  "askedAt": "2026-12-01T08:00:00.000Z",
  "expiresAt": "2026-12-02T08:00:05.000Z",
  "approveToken": "v1....",
  "declineToken": "v1....",
  "links": { "chat": "https://app.example.com/chats/665f...", "approve": "https://app.example.com/approvals/v1....", "decline": "..." }
}
```

`kind` is `question` when the agent asked something only the person can answer. A question has no tokens: its link opens the chat, where the person writes the answer.

## Several instances

The default `claim` lives in memory. With more than one process, back it with a store you share, for example Redis with node-redis:

```typescript
claim: async (requestId, expiresAt) =>
    (await redis.set(`approvals:${requestId}`, '1', { NX: true, PXAT: expiresAt.getTime() })) === 'OK',
```

## Good to know

- A token is spent when the decision is handed to the agent, even if that run then fails. The person can still answer in the chat.
- The tokens are signed with HMAC-SHA256 and compared in constant time. They carry ids only, never the question.
- openloops reads the answer with its `confirmation_gate` skill, the same as a typed answer. An approval of an MCP server is recorded for the version of its manifest that was asked about, and it is not applied if the server changed in between.

## Development

```bash
npm install --ignore-scripts
npm run typecheck
npm test
npm run build
```

The tests run against the real openloops entities with no database and no network: the chat lookup, the automation sync and the agent run (where the model calls happen) are replaced by fakes.

## License

MIT
