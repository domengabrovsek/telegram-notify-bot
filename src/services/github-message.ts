import type { GitHubUser, GitHubWebhookPayload } from '@/types';

/* Turns a GitHub webhook delivery into a Telegram message only when it needs the
   owner or closes the loop. Three kinds reach the chat:
   - ✅ Ready to merge: an approving review. The Claude reviewer approves only once
     none of its threads is open.
   - 🟡 Needs you: changes requested, a review requested from the owner, or a
     person other than the owner commenting or reviewing.
   - 🟣 Merged.
   Everything else (opened, pushed, closed unmerged, bot comments, the owner's own
   activity) stays out of the chat. */

type Kind = 'ready' | 'needs_you' | 'merged';

interface PrNotification {
  kind: Kind;
  reason: string;
  title?: string | undefined;
  actor?: string | undefined;
  body?: string | null | undefined;
  branch?: string | undefined;
  repository: string;
  link?: string | undefined;
}

const HEADERS: Record<Kind, string> = {
  ready: '✅ Ready to merge',
  needs_you: '🟡 Needs you',
  merged: '🟣 Merged',
};

const MAX_BODY_LENGTH = 300;

function isBot(user: GitHubUser | undefined): boolean {
  return user?.type === 'Bot';
}

/* True for activity by the repository owner, who does not need telling about it. */
function isOwner(user: GitHubUser | undefined, owner: string | undefined): boolean {
  return owner !== undefined && user?.login === owner;
}

/* A comment or review from a person who is not the owner. */
function fromSomeoneElse(user: GitHubUser | undefined, owner: string | undefined): boolean {
  return !isBot(user) && !isOwner(user, owner);
}

export function toPrNotification(event: string, payload: GitHubWebhookPayload): PrNotification | null {
  const repository = payload.repository?.full_name ?? payload.repository?.html_url ?? '';
  const owner = payload.repository?.owner?.login;
  const pr = payload.pull_request;

  switch (event) {
    case 'pull_request': {
      if (!pr || pr.base?.ref !== payload.repository?.default_branch) return null;

      if (payload.action === 'closed' && pr.merged) {
        const branch = pr.head?.ref && pr.base?.ref ? `${pr.head.ref} → ${pr.base.ref}` : undefined;
        return { kind: 'merged', reason: '', title: pr.title, branch, repository, link: pr.html_url };
      }
      if (
        payload.action === 'review_requested' &&
        isOwner(payload.requested_reviewer, owner) &&
        !isOwner(payload.sender, owner)
      ) {
        return {
          kind: 'needs_you',
          reason: 'Review requested',
          title: pr.title,
          actor: payload.sender?.login,
          repository,
          link: pr.html_url,
        };
      }
      return null;
    }

    case 'pull_request_review': {
      const { review } = payload;
      if (payload.action !== 'submitted' || isOwner(review?.user, owner)) return null;

      const common = {
        title: pr?.title,
        actor: review?.user?.login,
        repository,
        link: review?.html_url ?? pr?.html_url,
      };
      if (review?.state === 'approved') return { kind: 'ready', reason: '', ...common };
      if (review?.state === 'changes_requested') {
        return { kind: 'needs_you', reason: 'Changes requested', body: review.body, ...common };
      }
      /* A bot's plain review is the Claude reviewer's thread traffic, which ends in an approval. */
      if (review?.state === 'commented' && fromSomeoneElse(review.user, owner)) {
        return { kind: 'needs_you', reason: 'New review', body: review.body, ...common };
      }
      return null;
    }

    case 'issue_comment': {
      const { comment, issue } = payload;
      if (payload.action !== 'created' || !issue?.pull_request || !fromSomeoneElse(comment?.user, owner)) return null;
      return {
        kind: 'needs_you',
        reason: 'New comment',
        title: issue.title,
        actor: comment?.user?.login,
        body: comment?.body,
        repository,
        link: comment?.html_url,
      };
    }

    default:
      return null;
  }
}

export function formatPrNotification(n: PrNotification): string {
  const header = n.reason ? `${HEADERS[n.kind]}: ${n.reason}` : HEADERS[n.kind];

  let body = (n.body ?? '').trim();
  if (body.length > MAX_BODY_LENGTH) {
    body = `${body.substring(0, MAX_BODY_LENGTH)}...`;
  }

  const by = n.kind === 'ready' ? 'Approved by' : 'By';
  const lines = [
    n.title && `📝 ${n.title}`,
    n.actor && `👤 ${by} ${n.actor}`,
    body && `💭 ${body}`,
    n.branch && `🌿 ${n.branch}`,
    n.repository && `📦 ${n.repository}`,
    n.link && `🔗 ${n.link}`,
  ].filter(Boolean);

  return `${header}\n\n${lines.join('\n')}`;
}

export function buildGitHubMessage(event: string, payload: GitHubWebhookPayload): string | null {
  const notification = toPrNotification(event, payload);
  return notification ? formatPrNotification(notification) : null;
}
