import type { PrStatus } from '@/services/pr-status';
import type { GitHubUser, GitHubWebhookPayload } from '@/types';

/* Turns a GitHub webhook delivery into an event on the PR's one Telegram message.
   Events that matter to the owner count:
   - open: the PR was opened, reopened or marked ready for review.
   - needs_you: changes requested, a review requested from the owner, or a person
     other than the owner commenting or reviewing.
   - approved: an approving review. The Claude reviewer approves only once none of
     its threads is open.
   - merged, closed.
   Bot comments, the Claude reviewer's thread traffic and the owner's own comments
   are not events. */

export interface PrEvent {
  repo: string;
  number: number;
  status: PrStatus;
  note: string;
  title?: string | undefined;
  branch?: string | undefined;
  link?: string | undefined;
}

const MAX_SNIPPET_LENGTH = 80;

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

/* The first words of a comment, on one line, for the timeline. */
function snippet(body: string | null | undefined): string {
  const flat = (body ?? '').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const clipped = flat.length > MAX_SNIPPET_LENGTH ? `${flat.slice(0, MAX_SNIPPET_LENGTH - 3)}...` : flat;
  return `: "${clipped}"`;
}

function by(user: GitHubUser | undefined): string {
  return user?.login ? ` by ${user.login}` : '';
}

const OPEN_NOTES: Record<string, string> = {
  opened: 'Opened',
  reopened: 'Reopened',
  ready_for_review: 'Ready for review',
};

export function toPrEvent(event: string, payload: GitHubWebhookPayload): PrEvent | null {
  const repo = payload.repository?.full_name;
  const owner = payload.repository?.owner?.login;
  const pr = payload.pull_request;
  if (!repo) return null;

  switch (event) {
    case 'pull_request': {
      if (!pr?.number || pr.base?.ref !== payload.repository?.default_branch) return null;
      const common = {
        repo,
        number: pr.number,
        title: pr.title,
        branch: pr.head?.ref && pr.base?.ref ? `${pr.head.ref} → ${pr.base.ref}` : undefined,
        link: pr.html_url,
      };
      const action = payload.action ?? '';

      if (action in OPEN_NOTES) {
        return { ...common, status: 'open', note: `${OPEN_NOTES[action]}${by(payload.sender)}` };
      }
      if (action === 'closed') {
        return pr.merged
          ? { ...common, status: 'merged', note: `Merged${by(payload.sender)}` }
          : { ...common, status: 'closed', note: `Closed without merging${by(payload.sender)}` };
      }
      if (
        action === 'review_requested' &&
        isOwner(payload.requested_reviewer, owner) &&
        !isOwner(payload.sender, owner)
      ) {
        return { ...common, status: 'needs_you', note: `Review requested${by(payload.sender)}` };
      }
      return null;
    }

    case 'pull_request_review': {
      const { review } = payload;
      if (!pr?.number || payload.action !== 'submitted' || isOwner(review?.user, owner)) return null;

      const common = { repo, number: pr.number, title: pr.title, link: pr.html_url };
      if (review?.state === 'approved') return { ...common, status: 'approved', note: `Approved${by(review.user)}` };
      if (review?.state === 'changes_requested') {
        return { ...common, status: 'needs_you', note: `Changes requested${by(review.user)}${snippet(review.body)}` };
      }
      /* A bot's plain review is the Claude reviewer's thread traffic, which ends in an approval. */
      if (review?.state === 'commented' && fromSomeoneElse(review.user, owner)) {
        return { ...common, status: 'needs_you', note: `Review${by(review.user)}${snippet(review.body)}` };
      }
      return null;
    }

    case 'issue_comment': {
      const { comment, issue } = payload;
      if (payload.action !== 'created' || !issue?.pull_request || !issue.number) return null;
      if (!fromSomeoneElse(comment?.user, owner)) return null;
      return {
        repo,
        number: issue.number,
        title: issue.title,
        link: issue.html_url,
        status: 'needs_you',
        note: `Comment${by(comment?.user)}${snippet(comment?.body)}`,
      };
    }

    default:
      return null;
  }
}
