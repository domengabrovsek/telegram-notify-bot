import { toPrEvent } from '@/services/github-message';
import type { GitHubWebhookPayload } from '@/types';

const owner = { login: 'domengabrovsek', type: 'User' };
const repository = {
  html_url: 'https://github.com/domengabrovsek/home-infra',
  full_name: 'domengabrovsek/home-infra',
  default_branch: 'main',
  owner,
};
const prLink = 'https://github.com/domengabrovsek/home-infra/pull/42';
const pullRequest = {
  number: 42,
  title: 'feat: add webhook',
  html_url: prLink,
  user: owner,
  head: { ref: 'feat/webhook' },
  base: { ref: 'main' },
  merged: false,
};
const reviewerBot = { login: 'github-actions[bot]', type: 'Bot' };
const alice = { login: 'alice', type: 'User' };

const prEvent = (action: string, overrides: Partial<typeof pullRequest> = {}): GitHubWebhookPayload => ({
  action,
  repository,
  sender: owner,
  pull_request: { ...pullRequest, ...overrides },
});

const reviewEvent = (state: string, user = reviewerBot, body: string | null = null): GitHubWebhookPayload => ({
  action: 'submitted',
  repository,
  pull_request: pullRequest,
  review: { state, body, user, html_url: `${prLink}#pullrequestreview-1` },
});

const commentEvent = (user = alice, overrides: Partial<GitHubWebhookPayload> = {}): GitHubWebhookPayload => ({
  action: 'created',
  repository,
  issue: {
    number: 42,
    title: 'feat: add webhook',
    html_url: prLink,
    pull_request: { url: 'https://api.github.com/pulls/42' },
  },
  comment: { body: 'Can you rebase?', html_url: `${prLink}#issuecomment-1`, user },
  ...overrides,
});

const base = { repo: 'domengabrovsek/home-infra', number: 42, title: 'feat: add webhook', link: prLink };

describe('toPrEvent', () => {
  describe('open', () => {
    it('reports an opened PR with its branches', () => {
      expect(toPrEvent('pull_request', prEvent('opened'))).toEqual({
        ...base,
        branch: 'feat/webhook → main',
        status: 'open',
        note: 'Opened by domengabrovsek',
      });
    });

    it.each([
      ['reopened', 'Reopened by domengabrovsek'],
      ['ready_for_review', 'Ready for review by domengabrovsek'],
    ])('reports %s', (action, note) => {
      expect(toPrEvent('pull_request', prEvent(action))).toMatchObject({ status: 'open', note });
    });
  });

  describe('approved', () => {
    it('reports an approval, from the Claude reviewer too', () => {
      expect(toPrEvent('pull_request_review', reviewEvent('approved'))).toEqual({
        ...base,
        status: 'approved',
        note: 'Approved by github-actions[bot]',
      });
    });
  });

  describe('needs you', () => {
    it('reports changes requested with the start of the review text', () => {
      expect(
        toPrEvent('pull_request_review', reviewEvent('changes_requested', reviewerBot, 'Fix\n the test')),
      ).toMatchObject({ status: 'needs_you', note: 'Changes requested by github-actions[bot]: "Fix the test"' });
    });

    it('reports a plain review from a person', () => {
      expect(toPrEvent('pull_request_review', reviewEvent('commented', alice))).toMatchObject({
        status: 'needs_you',
        note: 'Review by alice',
      });
    });

    it('reports a comment from someone else and clips it to 80 characters', () => {
      const payload = commentEvent();
      payload.comment = { ...payload.comment, body: 'x'.repeat(100) };

      expect(toPrEvent('issue_comment', payload)).toEqual({
        ...base,
        status: 'needs_you',
        note: `Comment by alice: "${'x'.repeat(77)}..."`,
      });
    });

    it('reports a review requested from the owner by someone else', () => {
      const payload = { ...prEvent('review_requested'), sender: alice, requested_reviewer: owner };

      expect(toPrEvent('pull_request', payload)).toMatchObject({
        status: 'needs_you',
        note: 'Review requested by alice',
      });
    });
  });

  describe('closed', () => {
    it('reports a merged PR', () => {
      expect(toPrEvent('pull_request', prEvent('closed', { merged: true }))).toMatchObject({
        status: 'merged',
        note: 'Merged by domengabrovsek',
      });
    });

    it('reports a PR closed without merging', () => {
      expect(toPrEvent('pull_request', prEvent('closed'))).toMatchObject({
        status: 'closed',
        note: 'Closed without merging by domengabrovsek',
      });
    });

    it('ignores PRs that target a branch other than the default branch', () => {
      expect(toPrEvent('pull_request', prEvent('closed', { merged: true, base: { ref: 'release' } }))).toBeNull();
    });
  });

  describe('stays quiet', () => {
    it.each(['synchronize', 'edited', 'labeled'])('on pull_request %s', (action) => {
      expect(toPrEvent('pull_request', prEvent(action))).toBeNull();
    });

    it('on a review requested from someone other than the owner', () => {
      const payload = { ...prEvent('review_requested'), requested_reviewer: reviewerBot };
      expect(toPrEvent('pull_request', payload)).toBeNull();
    });

    it('on the Claude reviewer thread traffic', () => {
      expect(toPrEvent('pull_request_review', reviewEvent('commented'))).toBeNull();
    });

    it("on the owner's own reviews and comments", () => {
      expect(toPrEvent('pull_request_review', reviewEvent('commented', owner))).toBeNull();
      expect(toPrEvent('pull_request_review', reviewEvent('approved', owner))).toBeNull();
      expect(toPrEvent('issue_comment', commentEvent(owner))).toBeNull();
    });

    it('on bot comments, plain-issue comments and edits', () => {
      expect(toPrEvent('issue_comment', commentEvent(reviewerBot))).toBeNull();
      expect(toPrEvent('issue_comment', commentEvent(alice, { issue: { number: 7, title: 'bug' } }))).toBeNull();
      expect(toPrEvent('issue_comment', commentEvent(alice, { action: 'edited' }))).toBeNull();
    });

    it('on dismissed reviews', () => {
      expect(toPrEvent('pull_request_review', reviewEvent('dismissed', alice))).toBeNull();
    });

    it('on review comments, which arrive again as a review', () => {
      expect(toPrEvent('pull_request_review_comment', { action: 'created', repository })).toBeNull();
    });

    it('on events it does not handle', () => {
      expect(toPrEvent('push', { repository })).toBeNull();
    });

    it('without a repository name to key the message on', () => {
      expect(toPrEvent('pull_request', { ...prEvent('opened'), repository: { default_branch: 'main' } })).toBeNull();
    });
  });
});
