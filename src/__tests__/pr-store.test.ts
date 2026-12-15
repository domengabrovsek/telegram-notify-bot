const { mockSend } = vi.hoisted(() => ({ mockSend: vi.fn() }));

vi.mock('@aws-sdk/client-dynamodb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@aws-sdk/client-dynamodb')>();
  return {
    ...actual,
    DynamoDBClient: vi.fn(function DynamoDBClient() {
      return { send: mockSend };
    }),
  };
});

import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { createPr, getPr, type PrRecord, prKey, replacePr, setMessageId, takeClaim } from '@/services/pr-store';

const record: PrRecord = {
  key: 'o/r#1',
  repo: 'o/r',
  number: 1,
  chatId: '111',
  bot: 'default',
  messageId: 9,
  claimedAt: 1000,
  title: 'feat: x',
  status: 'approved',
  timeline: [{ at: 1000, status: 'approved', note: 'Approved' }],
  deliveries: ['d1'],
  version: 2,
  expiresAt: 5000,
};

const conditionFailed = () =>
  new ConditionalCheckFailedException({ message: 'The conditional request failed', $metadata: {} });
const lastInput = () => mockSend.mock.calls.at(-1)?.[0]?.input;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.PR_MESSAGES_TABLE = 'telegram-notify-bot-pr-messages';
  mockSend.mockResolvedValue({});
});

describe('prKey', () => {
  it('is repo#number, case-insensitive on the repo', () => {
    expect(prKey('Domen/Home-Infra', 42)).toBe('domen/home-infra#42');
  });
});

describe('getPr', () => {
  it('round-trips a record written by createPr, with a consistent read', async () => {
    await createPr(record);
    const item = lastInput().Item;
    mockSend.mockResolvedValue({ Item: item });

    await expect(getPr('o/r#1')).resolves.toEqual({ ...record, branch: undefined, link: undefined });
    expect(lastInput()).toMatchObject({ Key: { pk: { S: 'o/r#1' } }, ConsistentRead: true });
  });

  it('returns undefined for an unknown PR', async () => {
    await expect(getPr('o/r#2')).resolves.toBeUndefined();
  });
});

describe('createPr', () => {
  it('writes only when no record exists', async () => {
    await expect(createPr(record)).resolves.toBe(true);
    expect(lastInput()).toMatchObject({
      TableName: 'telegram-notify-bot-pr-messages',
      ConditionExpression: 'attribute_not_exists(pk)',
    });
  });

  it('returns false when another event created it first', async () => {
    mockSend.mockRejectedValue(conditionFailed());
    await expect(createPr(record)).resolves.toBe(false);
  });

  it('rethrows other errors', async () => {
    mockSend.mockRejectedValue(new Error('throttled'));
    await expect(createPr(record)).rejects.toThrow('throttled');
  });
});

describe('replacePr', () => {
  it('updates content fields on a version match and leaves messageId and claimedAt alone', async () => {
    await expect(replacePr(record, 1)).resolves.toBe(true);

    const input = lastInput();
    expect(input.ConditionExpression).toBe('#version = :expected');
    expect(input.ExpressionAttributeValues[':expected']).toEqual({ N: '1' });
    expect(input.UpdateExpression).toContain('#timeline = :timeline');
    expect(input.UpdateExpression).not.toContain('messageId');
    expect(input.UpdateExpression).not.toContain('claimedAt');
  });

  it('returns false on a version conflict', async () => {
    mockSend.mockRejectedValue(conditionFailed());
    await expect(replacePr(record, 1)).resolves.toBe(false);
  });
});

describe('setMessageId', () => {
  it('sets the first message id only when none is stored', async () => {
    await setMessageId('o/r#1', 9, undefined);
    expect(lastInput().ConditionExpression).toBe('attribute_exists(pk) AND attribute_not_exists(messageId)');
  });

  it('replaces a message id only if it is still the one that failed', async () => {
    await setMessageId('o/r#1', 10, 9);
    expect(lastInput()).toMatchObject({
      ConditionExpression: 'messageId = :previous',
      ExpressionAttributeValues: { ':id': { N: '10' }, ':previous': { N: '9' } },
    });
  });
});

describe('takeClaim', () => {
  it('takes a stale claim only if nobody posted or claimed since', async () => {
    mockSend.mockRejectedValue(conditionFailed());
    await expect(takeClaim('o/r#1', 1000, 2000)).resolves.toBe(false);
    expect(lastInput().ConditionExpression).toBe('claimedAt = :stale AND attribute_not_exists(messageId)');
  });
});
