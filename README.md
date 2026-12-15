# telegram-notify-bot 🤖

Sends me a Telegram message when something in my repos needs attention. One Lambda behind a public Function URL: POST a chat ID and some text, it forwards to the Telegram Bot API. The notification workflows in [domengabrovsek/github-actions](https://github.com/domengabrovsek/github-actions) are its main caller.

## How it works

```mermaid
flowchart LR
    Caller[GitHub Actions / curl]
    URL[Lambda Function URL]
    Lambda[Lambda]
    SSM[SSM Parameter Store]
    Telegram[Telegram Bot API]
    EB[EventBridge]

    Caller -- POST --> URL
    URL --> Lambda
    Lambda -- token + chat IDs, cached 24h --> SSM
    Lambda -- retry with backoff --> Telegram
    EB -- ping every 5 min --> Lambda
```

The Function URL is unauthenticated at the edge because Telegram cannot sign its webhook calls. Authorization happens in the handler instead: only chat IDs on the allowlist get a message delivered, everything else is dropped and the admin chat gets an alert with the caller's details. Bot token and chat IDs live in SSM as encrypted parameters, read once per container and cached for 24 hours.

The same endpoint takes both kinds of traffic: Telegram webhook updates (registered automatically on deploy) and direct API calls from CI. Webhook updates are never echoed back, so messaging the bot does nothing except trip an alert if you are not on the allowlist.

## Sending a message

```bash
curl -X POST "$WEBHOOK_URL" \
  -H "Content-Type: application/json" \
  -d '{"chat_id": "123456789", "message": {"text": "Deploy finished"}}'
```

Add `"bot": "jarvis"` to send as the Jarvis bot instead, to the owner's chat with it. The Lambda reads that bot's token and chat ID from `/personal-api/reminders`, the reminders service's env blob, so the token is rotated in one place. The `chat_id` must still be on the allowlist. If the Jarvis send fails, the message goes out through this bot instead.

Plain text only, 4096 characters max. The endpoint always answers `200` so Telegram does not queue retries, which means a rejected or failed send shows up in CloudWatch, not in the response. Telegram 429s, 5xx and network errors are retried twice with exponential backoff, and each request times out after 4 seconds.

### Attaching a deploy to a PR

A deploy notification can land on the PR's message instead of arriving as a new one:

```json
{
  "chat_id": "123456789",
  "message": { "text": "✅ Deployment Succeeded" },
  "pr": { "repo": "owner/name", "number": 123 },
  "state": "deployed"
}
```

`state` is `deploying`, `deployed` or `deploy_failed`. If the PR is merged and has a message in that same chat, the Lambda adds the deploy to its timeline, edits it and sets the reaction, and sends nothing else. A repeat of the last deploy entry is not added again. If the PR has no message or is not merged, or `pr`/`state` is malformed, or the attach fails, the text goes out as a normal message. The `chat_id` allow-list check runs first either way.

## GitHub webhooks

A request carrying an `X-GitHub-Event` header is a GitHub repository webhook. The handler checks `X-Hub-Signature-256` against the secret in SSM `/telegram-notify-bot/github-webhook-secret`, which OpenTofu generates.

Each PR gets one message in the admin chat. The first event the Lambda handles for a PR sends it; every later event edits it in place and sets the bot's reaction to the PR's current status. The message shows the title, branch, repo and link, the status, and a timeline of events with Ljubljana times. Edits and reactions do not notify, only the first post does.

| Status | Reaction | Events |
|--------|----------|--------|
| In review | 👀 | opened, reopened, ready for review |
| Needs you | ✍ | changes requested, a review requested from the owner, someone other than the owner commenting or reviewing |
| Ready to merge | 👍 | an approving review. The Claude reviewer approves only once none of its threads is open |
| Merged | 🎉 | merged into the default branch |
| Closed | 👎 | closed without merging |
| Deploying | ⚡ | a deploy start attached through the API |
| Deployed | 🏆 | a deploy attached through the API |
| Deploy failed | 😱 | a failed deploy attached through the API |

Bots may set one reaction per message, from Telegram's fixed [ReactionTypeEmoji](https://core.telegram.org/bots/api#reactiontypeemoji) list, so the mapping lives in `src/services/pr-status.ts`. A merged PR changes status only on a deploy, and a late "opened" never undoes a review.

The DynamoDB table `telegram-notify-bot-pr-messages` keeps one row per PR (`repo#number`): chat, sending bot, message id and timeline, expiring 60 days after the last event. Writes are conditional, so two concurrent first events send one message and no event is lost. A redelivered webhook (same `X-GitHub-Delivery`) is not added twice. If the message can no longer be edited, a new one replaces it.

- A bad or missing signature gets `401` and sends nothing. `ping` and unhandled events get `200` and send nothing.
- It handles `pull_request` (opened, reopened, ready_for_review, closed, review_requested) on the default branch, `issue_comment` (created, on a PR) and `pull_request_review` (submitted). Comments and reviews by bots are skipped.
- A failed Telegram or DynamoDB call returns `502`, so the delivery shows as failed in GitHub and can be redelivered.

## Deploying

You need an AWS account, [OpenTofu](https://opentofu.org) 1.6+, Node 26, an S3 bucket for state, and a bot token from [@BotFather](https://t.me/botfather).

```bash
npm install
npm run build                                   # dist/index.mjs is what OpenTofu zips
cd terraform
cp terraform.tfvars.example terraform.tfvars    # bot token, chat IDs, state bucket
cp backend.hcl.example backend.hcl              # state bucket + region
tofu init -backend-config=backend.hcl
tofu apply                                      # also calls setWebhook with the new URL
```

`tofu apply` prints the Function URL as a sensitive output (`tofu output webhook_url`). Deploys also run from GitHub Actions on push to `main`. Full walkthrough, including how to find your chat ID: [docs/setup.md](docs/setup.md).

## Scripts

```bash
npm run build        # bundle the Lambda with vite
npm run dev          # rebuild on change
npm run test         # vitest
npm run typecheck    # tsc --noEmit
npm run lint         # biome check
npm run lint:fix     # biome check --write
npm run tofu:plan    # preview infrastructure changes
npm run tofu:apply   # deploy
npm run tofu:destroy # tear it all down
```

## Docs

- [Architecture](docs/architecture.md) - AWS resources, IAM, request flow
- [Configuration](docs/configuration.md) - OpenTofu variables, GitHub Actions secrets
- [Setup](docs/setup.md) - bot creation, chat ID, first deploy
- [CI/CD](docs/ci-cd.md) - workflows and OIDC authentication

## License

MIT - [Domen Gabrovsek](https://github.com/domengabrovsek)
