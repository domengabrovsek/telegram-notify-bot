import { formatTime, nextStatus, type PrStatus, REACTIONS, renderPrMessage } from '@/services/pr-status';

/* Telegram's ReactionTypeEmoji list, the part this bot uses and the look-alikes it must avoid. */
const ALLOWED = ['👀', '✍', '👍', '🎉', '👎', '⚡', '🏆', '😱'];

describe('REACTIONS', () => {
  it('maps every status to one emoji Telegram accepts as a bot reaction', () => {
    expect(REACTIONS).toEqual({
      open: '👀',
      needs_you: '✍',
      approved: '👍',
      merged: '🎉',
      closed: '👎',
      deploying: '⚡',
      deployed: '🏆',
      deploy_failed: '😱',
    });
    for (const emoji of Object.values(REACTIONS)) expect(ALLOWED).toContain(emoji);
  });

  it('sends ✍ without the variation selector Telegram rejects', () => {
    expect([...REACTIONS.needs_you]).toEqual(['✍']);
  });
});

describe('nextStatus', () => {
  it.each<[PrStatus | undefined, PrStatus, PrStatus]>([
    [undefined, 'needs_you', 'needs_you'],
    ['open', 'needs_you', 'needs_you'],
    ['needs_you', 'approved', 'approved'],
    ['approved', 'needs_you', 'needs_you'],
    ['approved', 'merged', 'merged'],
    ['open', 'closed', 'closed'],
    ['closed', 'open', 'open'],
    ['merged', 'deploying', 'deploying'],
    ['deploying', 'deployed', 'deployed'],
    ['deploying', 'deploy_failed', 'deploy_failed'],
    ['merged', 'deployed', 'deployed'],
    ['deployed', 'deploy_failed', 'deploy_failed'],
    ['deploy_failed', 'deployed', 'deployed'],
  ])('%s + %s -> %s', (current, event, expected) => {
    expect(nextStatus(current, event)).toBe(expected);
  });

  it.each<[PrStatus, PrStatus]>([
    ['approved', 'open'],
    ['needs_you', 'open'],
    ['merged', 'needs_you'],
    ['merged', 'open'],
    ['deployed', 'approved'],
    ['closed', 'needs_you'],
    ['open', 'deployed'],
    ['approved', 'deploy_failed'],
    ['closed', 'deployed'],
    ['approved', 'deploying'],
    ['deploying', 'needs_you'],
  ])('keeps %s when a late or stray %s arrives', (current, event) => {
    expect(nextStatus(current, event)).toBe(current);
  });
});

describe('formatTime', () => {
  it('shows Ljubljana time, CET in winter', () => {
    expect(formatTime(Date.UTC(2026, 11, 15, 13, 5))).toBe('15 Dec 14:05');
  });

  it('shows Ljubljana time, CEST in summer', () => {
    expect(formatTime(Date.UTC(2026, 6, 1, 22, 30))).toBe('2 Jul 00:30');
  });
});

describe('renderPrMessage', () => {
  const view = {
    repo: 'domengabrovsek/home-infra',
    number: 42,
    title: 'feat: add webhook',
    branch: 'feat/webhook → main',
    link: 'https://github.com/domengabrovsek/home-infra/pull/42',
  };

  it('shows the status, the PR and a timeline with times', () => {
    const text = renderPrMessage({
      ...view,
      status: 'approved',
      timeline: [
        { at: Date.UTC(2026, 11, 15, 13, 0), status: 'open', note: 'Opened by domengabrovsek' },
        { at: Date.UTC(2026, 11, 15, 13, 20), status: 'approved', note: 'Approved by github-actions[bot]' },
      ],
    });

    expect(text).toBe(
      [
        '👍 Ready to merge',
        '',
        '📝 feat: add webhook',
        '🌿 feat/webhook → main',
        '📦 domengabrovsek/home-infra #42',
        '🔗 https://github.com/domengabrovsek/home-infra/pull/42',
        '',
        '15 Dec 14:00 👀 Opened by domengabrovsek',
        '15 Dec 14:20 👍 Approved by github-actions[bot]',
      ].join('\n'),
    );
  });

  it('leaves out what it does not know', () => {
    expect(renderPrMessage({ repo: 'o/r', number: 1, status: 'deployed', timeline: [] })).toBe(
      '🏆 Deployed\n\n📦 o/r #1',
    );
  });

  it('passes markup-like titles through untouched, since it sends plain text', () => {
    const text = renderPrMessage({ ...view, title: '<b>*fix*</b> _a_ [b](c)', status: 'open', timeline: [] });
    expect(text).toContain('📝 <b>*fix*</b> _a_ [b](c)');
  });

  it('stays within the 4096-character Telegram limit', () => {
    const text = renderPrMessage({ ...view, title: 'x'.repeat(5000), status: 'open', timeline: [] });
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain(`📝 ${'x'.repeat(197)}...`);
  });
});
