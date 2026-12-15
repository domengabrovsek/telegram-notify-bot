import type { PrRecord } from '@/services/pr-store';

/* An in-memory store with DynamoDB's conditional semantics. Every call yields to
   the event loop first, so concurrent callers interleave as they would in Lambda. */
const table = new Map<string, PrRecord>();
const tick = () => new Promise((resolve) => setImmediate(resolve));
const copy = (record: PrRecord): PrRecord => structuredClone(record);

vi.mock('@/services/pr-store', () => ({
  prKey: (repo: string, number: number) => `${repo.toLowerCase()}#${number}`,
  getPr: vi.fn(async (key: string) => {
    await tick();
    const record = table.get(key);
    return record ? copy(record) : undefined;
  }),
  createPr: vi.fn(async (record: PrRecord) => {
    await tick();
    if (table.has(record.key)) return false;
    table.set(record.key, copy(record));
    return true;
  }),
  replacePr: vi.fn(async (record: PrRecord, expected: number) => {
    await tick();
    const current = table.get(record.key);
    if (current?.version !== expected) return false;
    table.set(record.key, { ...copy(record), messageId: current.messageId, claimedAt: current.claimedAt });
    return true;
  }),
  setMessageId: vi.fn(async (key: string, messageId: number, previous: number | undefined) => {
    await tick();
    const current = table.get(key);
    if (!current || current.messageId !== previous) return false;
    current.messageId = messageId;
    return true;
  }),
  takeClaim: vi.fn(async (key: string, stale: number, now: number) => {
    await tick();
    const current = table.get(key);
    if (!current || current.claimedAt !== stale || current.messageId !== undefined) return false;
    current.claimedAt = now;
    return true;
  }),
}));

vi.mock('@/services/config', () => ({
  getTelegramConfig: vi.fn(),
  getJarvisTarget: vi.fn(),
}));

vi.mock('@/services/telegram-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/services/telegram-client')>();
  return {
    TelegramError: actual.TelegramError,
    sendMessage: vi.fn(),
    editMessageText: vi.fn(),
    setMessageReaction: vi.fn(),
  };
});

import { getJarvisTarget, getTelegramConfig } from '@/services/config';
import { applyPrEvent, attachToPr, type PrEventInput } from '@/services/pr-thread';
import { editMessageText, sendMessage, setMessageReaction, TelegramError } from '@/services/telegram-client';

const mockSend = vi.mocked(sendMessage);
const mockEdit = vi.mocked(editMessageText);
const mockReact = vi.mocked(setMessageReaction);

const target = { chatId: '111', bot: 'default' as const };
const key = 'domengabrovsek/home-infra#42';

const event = (overrides: Partial<PrEventInput> = {}): PrEventInput => ({
  repo: 'domengabrovsek/home-infra',
  number: 42,
  status: 'open',
  note: 'Opened by domengabrovsek',
  title: 'feat: add webhook',
  link: 'https://github.com/domengabrovsek/home-infra/pull/42',
  ...overrides,
});

const lastEditText = () => mockEdit.mock.calls.at(-1)?.[0] ?? '';

let nextMessageId = 100;

beforeEach(() => {
  vi.clearAllMocks();
  table.clear();
  nextMessageId = 100;
  vi.mocked(getTelegramConfig).mockResolvedValue({ botToken: 'bot-token', adminChatId: '111', additionalChatIds: [] });
  vi.mocked(getJarvisTarget).mockResolvedValue({ botToken: 'jarvis-token', chatId: '444' });
  mockSend.mockImplementation(async () => nextMessageId++);
  mockEdit.mockResolvedValue();
  mockReact.mockResolvedValue();
});

describe('applyPrEvent', () => {
  it('sends the first event as a new message, stores its id and reacts', async () => {
    const outcome = await applyPrEvent(event({ deliveryId: 'd1' }), target);

    expect(outcome).toBe('sent');
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend).toHaveBeenCalledWith(expect.stringContaining('👀 In review'), '111', 'bot-token');
    expect(mockReact).toHaveBeenCalledWith('👀', '111', 100, 'bot-token');
    expect(table.get(key)).toMatchObject({ messageId: 100, chatId: '111', bot: 'default', version: 1 });
    expect(table.get(key)?.expiresAt).toBeGreaterThan(Date.now() / 1000 + 59 * 24 * 3600);
  });

  it('edits the same message for later events and never sends another', async () => {
    await applyPrEvent(event({ deliveryId: 'd1' }), target);
    const outcome = await applyPrEvent(
      event({ status: 'approved', note: 'Approved by github-actions[bot]', deliveryId: 'd2' }),
      target,
    );

    expect(outcome).toBe('edited');
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockEdit).toHaveBeenCalledWith(expect.stringContaining('👍 Ready to merge'), '111', 100, 'bot-token');
    expect(lastEditText()).toContain('👀 Opened by domengabrovsek');
    expect(lastEditText()).toContain('👍 Approved by github-actions[bot]');
    expect(mockReact).toHaveBeenLastCalledWith('👍', '111', 100, 'bot-token');
  });

  it('adds a redelivered webhook only once but still syncs the message', async () => {
    await applyPrEvent(event({ deliveryId: 'd1' }), target);
    await applyPrEvent(event({ status: 'merged', note: 'Merged', deliveryId: 'd2' }), target);
    await applyPrEvent(event({ status: 'merged', note: 'Merged', deliveryId: 'd2' }), target);

    expect(table.get(key)?.timeline).toHaveLength(2);
    expect(mockEdit).toHaveBeenCalledTimes(2);
  });

  it('lets only one of two concurrent first events send, and the post shows both', async () => {
    let releaseSend: () => void = () => {};
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    mockSend.mockImplementationOnce(async () => {
      await sendGate;
      return nextMessageId++;
    });

    const first = applyPrEvent(event({ deliveryId: 'd1' }), target);
    const second = applyPrEvent(event({ status: 'approved', note: 'Approved by alice', deliveryId: 'd2' }), target);
    const b = await second;
    releaseSend();
    const a = await first;

    expect([a, b].sort()).toEqual(['pending', 'sent']);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(table.get(key)?.timeline).toHaveLength(2);
    expect(table.get(key)?.messageId).toBe(100);
    expect(lastEditText()).toContain('Opened by domengabrovsek');
    expect(lastEditText()).toContain('Approved by alice');
  });

  it('loses no event when many arrive at once', async () => {
    await applyPrEvent(event({ deliveryId: 'd0' }), target);
    await Promise.all(
      ['d1', 'd2', 'd3'].map((id) =>
        applyPrEvent(event({ status: 'needs_you', note: `Comment ${id}`, deliveryId: id }), target),
      ),
    );

    const record = table.get(key);
    expect(record?.timeline.map((e) => e.note)).toEqual(
      expect.arrayContaining(['Comment d1', 'Comment d2', 'Comment d3']),
    );
    expect(record?.version).toBe(4);
    expect(mockSend).toHaveBeenCalledTimes(1);
    for (const id of ['d1', 'd2', 'd3']) expect(lastEditText()).toContain(`Comment ${id}`);
  });

  it('sends a new message and stores its id when the old one cannot be edited', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await applyPrEvent(event({ deliveryId: 'd1' }), target);
    mockEdit.mockRejectedValueOnce(
      new TelegramError('Failed to edit message', 400, 'Bad Request: message to edit not found'),
    );

    const outcome = await applyPrEvent(event({ status: 'merged', note: 'Merged', deliveryId: 'd2' }), target);

    expect(outcome).toBe('edited');
    expect(mockSend).toHaveBeenCalledTimes(2);
    expect(mockSend).toHaveBeenLastCalledWith(expect.stringContaining('🎉 Merged'), '111', 'bot-token');
    expect(table.get(key)?.messageId).toBe(101);
    expect(mockReact).toHaveBeenLastCalledWith('🎉', '111', 101, 'bot-token');
  });

  it('fails when Telegram fails for another reason, so GitHub can redeliver', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await applyPrEvent(event({ deliveryId: 'd1' }), target);
    mockEdit.mockRejectedValueOnce(new TelegramError('Failed to edit message', 502, 'Bad Gateway'));

    await expect(applyPrEvent(event({ status: 'merged', note: 'Merged', deliveryId: 'd2' }), target)).rejects.toThrow(
      'Failed to edit message',
    );
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('keeps the edit when only the reaction fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockReact.mockRejectedValue(new TelegramError('Failed to set reaction', 400, 'Bad Request: REACTION_INVALID'));

    await expect(applyPrEvent(event({ deliveryId: 'd1' }), target)).resolves.toBe('sent');
  });

  it('takes over sending when the first creator died before posting', async () => {
    const stale = Date.now() - 60_000;
    table.set(key, {
      key,
      repo: 'domengabrovsek/home-infra',
      number: 42,
      chatId: '111',
      bot: 'default',
      claimedAt: stale,
      status: 'open',
      timeline: [{ at: stale, status: 'open', note: 'Opened' }],
      deliveries: ['d1'],
      version: 1,
      expiresAt: 0,
    });

    const outcome = await applyPrEvent(event({ status: 'approved', note: 'Approved', deliveryId: 'd2' }), target);

    expect(outcome).toBe('sent');
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(table.get(key)?.messageId).toBe(100);
  });

  it('edits with the bot that sent the message', async () => {
    table.set(key, {
      key,
      repo: 'domengabrovsek/home-infra',
      number: 42,
      chatId: '444',
      bot: 'jarvis',
      messageId: 7,
      claimedAt: 0,
      status: 'open',
      timeline: [],
      deliveries: [],
      version: 1,
      expiresAt: 0,
    });

    await applyPrEvent(event({ status: 'merged', note: 'Merged' }), target);

    expect(mockEdit).toHaveBeenCalledWith(expect.any(String), '444', 7, 'jarvis-token');
  });
});

describe('attachToPr', () => {
  it('appends a deploy to the stored message, edits it and reacts', async () => {
    await applyPrEvent(event({ deliveryId: 'd1' }), target);
    await applyPrEvent(event({ status: 'merged', note: 'Merged', deliveryId: 'd2' }), target);

    const outcome = await attachToPr(event({ status: 'deployed', note: 'Deployed' }), '111');

    expect(outcome).toBe('edited');
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(lastEditText()).toMatch(/^🏆 Deployed/);
    expect(lastEditText()).toContain('🏆 Deployed\n');
    expect(mockReact).toHaveBeenLastCalledWith('🏆', '111', 100, 'bot-token');
  });

  it('reports missing when the PR has no message', async () => {
    expect(await attachToPr(event({ status: 'deployed', note: 'Deployed' }), '111')).toBe('missing');
    expect(mockSend).not.toHaveBeenCalled();
    expect(table.size).toBe(0);
  });

  it('reports missing for a PR that is not merged, so a deploy cannot relabel it', async () => {
    await applyPrEvent(event({ deliveryId: 'd1' }), target);

    expect(await attachToPr(event({ status: 'deployed', note: 'Deployed' }), '111')).toBe('missing');
    expect(table.get(key)?.status).toBe('open');
    expect(table.get(key)?.timeline).toHaveLength(1);
  });

  it('does not repeat an identical deploy in the timeline', async () => {
    await applyPrEvent(event({ deliveryId: 'd1' }), target);
    await applyPrEvent(event({ status: 'merged', note: 'Merged', deliveryId: 'd2' }), target);

    for (let i = 0; i < 5; i++) await attachToPr(event({ status: 'deployed', note: 'Deployed' }), '111');

    expect(table.get(key)?.timeline.map((e) => e.status)).toEqual(['open', 'merged', 'deployed']);
  });

  it("reports missing when the message lives in another chat than the caller's", async () => {
    await applyPrEvent(event({ deliveryId: 'd1' }), target);

    expect(await attachToPr(event({ status: 'deployed', note: 'Deployed' }), '222')).toBe('missing');
    expect(table.get(key)?.timeline).toHaveLength(1);
  });
});
