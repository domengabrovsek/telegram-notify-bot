import { buildGitHubMessage } from '@/services/github-message';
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
  issue: { title: 'feat: add webhook', pull_request: { url: 'https://api.github.com/pulls/42' } },
  comment: { body: 'Can you rebase?', html_url: `${prLink}#issuecomment-1`, user },
  ...overrides,
});

describe('buildGitHubMessage', () => {
  describe('ready to merge', () => {
    it('reports an approval, from the Claude reviewer too', () => {
      expect(buildGitHubMessage('pull_request_review', reviewEvent('approved'))).toBe(
        [
          '✅ Ready to merge',
          '',
          '📝 feat: add webhook',
          '👤 Approved by github-actions[bot]',
          '📦 domengabrovsek/home-infra',
          `🔗 ${prLink}#pullrequestreview-1`,
        ].join('\n'),
      );
    });
  });

  describe('needs you', () => {
    it('reports changes requested with the review text', () => {
      expect(
        buildGitHubMessage('pull_request_review', reviewEvent('changes_requested', reviewerBot, 'Fix the test')),
      ).toBe(
        [
          '🟡 Needs you: Changes requested',
          '',
          '📝 feat: add webhook',
          '👤 By github-actions[bot]',
          '💭 Fix the test',
          '📦 domengabrovsek/home-infra',
          `🔗 ${prLink}#pullrequestreview-1`,
        ].join('\n'),
      );
    });

    it('reports a plain review from a person', () => {
      expect(buildGitHubMessage('pull_request_review', reviewEvent('commented', alice))).toContain(
        '🟡 Needs you: New review',
      );
    });

    it('reports a comment from someone else and truncates it to 300 characters', () => {
      const payload = commentEvent();
      payload.comment = { ...payload.comment, body: 'x'.repeat(301) };

      expect(buildGitHubMessage('issue_comment', payload)).toBe(
        [
          '🟡 Needs you: New comment',
          '',
          '📝 feat: add webhook',
          '👤 By alice',
          `💭 ${'x'.repeat(300)}...`,
          '📦 domengabrovsek/home-infra',
          `🔗 ${prLink}#issuecomment-1`,
        ].join('\n'),
      );
    });

    it('reports a review requested from the owner by someone else', () => {
      const payload = { ...prEvent('review_requested'), sender: alice, requested_reviewer: owner };

      expect(buildGitHubMessage('pull_request', payload)).toContain(
        '🟡 Needs you: Review requested\n\n📝 feat: add webhook\n👤 By alice',
      );
    });
  });

  describe('merged', () => {
    it('reports a merged PR with its branches', () => {
      expect(buildGitHubMessage('pull_request', prEvent('closed', { merged: true }))).toBe(
        [
          '🟣 Merged',
          '',
          '📝 feat: add webhook',
          '🌿 feat/webhook → main',
          '📦 domengabrovsek/home-infra',
          `🔗 ${prLink}`,
        ].join('\n'),
      );
    });

    it('ignores PRs that target a branch other than the default branch', () => {
      expect(
        buildGitHubMessage('pull_request', prEvent('closed', { merged: true, base: { ref: 'release' } })),
      ).toBeNull();
    });
  });

  describe('stays quiet', () => {
    it.each(['opened', 'synchronize', 'reopened', 'ready_for_review'])('on pull_request %s', (action) => {
      expect(buildGitHubMessage('pull_request', prEvent(action))).toBeNull();
    });

    it('on a PR closed without merging', () => {
      expect(buildGitHubMessage('pull_request', prEvent('closed'))).toBeNull();
    });

    it('on a review requested from someone other than the owner', () => {
      const payload = { ...prEvent('review_requested'), requested_reviewer: reviewerBot };
      expect(buildGitHubMessage('pull_request', payload)).toBeNull();
    });

    it('on the Claude reviewer thread traffic', () => {
      expect(buildGitHubMessage('pull_request_review', reviewEvent('commented'))).toBeNull();
    });

    it("on the owner's own reviews and comments", () => {
      expect(buildGitHubMessage('pull_request_review', reviewEvent('commented', owner))).toBeNull();
      expect(buildGitHubMessage('pull_request_review', reviewEvent('approved', owner))).toBeNull();
      expect(buildGitHubMessage('issue_comment', commentEvent(owner))).toBeNull();
    });

    it('on bot comments, plain-issue comments and edits', () => {
      expect(buildGitHubMessage('issue_comment', commentEvent(reviewerBot))).toBeNull();
      expect(buildGitHubMessage('issue_comment', commentEvent(alice, { issue: { title: 'bug' } }))).toBeNull();
      expect(buildGitHubMessage('issue_comment', commentEvent(alice, { action: 'edited' }))).toBeNull();
    });

    it('on dismissed reviews', () => {
      expect(buildGitHubMessage('pull_request_review', reviewEvent('dismissed', alice))).toBeNull();
    });

    it('on review comments, which arrive again as a review', () => {
      expect(buildGitHubMessage('pull_request_review_comment', { action: 'created', repository })).toBeNull();
    });

    it('on events it does not handle', () => {
      expect(buildGitHubMessage('push', { repository })).toBeNull();
    });
  });
});
