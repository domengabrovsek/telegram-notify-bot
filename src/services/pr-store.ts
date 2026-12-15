import {
  type AttributeValue,
  ConditionalCheckFailedException,
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import type { PrStatus, TimelineEntry } from '@/services/pr-status';

export type BotName = 'default' | 'jarvis';

/* One PR's Telegram message. version counts content changes and guards every
   rewrite; messageId and claimedAt change in place without bumping it. */
export interface PrRecord {
  key: string;
  repo: string;
  number: number;
  chatId: string;
  bot: BotName;
  messageId?: number | undefined;
  claimedAt: number;
  title?: string | undefined;
  branch?: string | undefined;
  link?: string | undefined;
  status: PrStatus;
  timeline: TimelineEntry[];
  deliveries: string[];
  version: number;
  expiresAt: number;
}

const client = new DynamoDBClient({
  region: process.env.AWS_REGION || 'eu-central-1',
  requestHandler: { connectionTimeout: 1000, requestTimeout: 3000 },
});

function tableName(): string {
  const name = process.env.PR_MESSAGES_TABLE;
  if (!name) throw new Error('Configuration error: PR_MESSAGES_TABLE is not set');
  return name;
}

export function prKey(repo: string, number: number): string {
  return `${repo.toLowerCase()}#${number}`;
}

const s = (value: string): AttributeValue => ({ S: value });
const n = (value: number): AttributeValue => ({ N: String(value) });

function toItem(r: PrRecord): Record<string, AttributeValue> {
  const item: Record<string, AttributeValue> = {
    pk: s(r.key),
    repo: s(r.repo),
    number: n(r.number),
    chatId: s(r.chatId),
    bot: s(r.bot),
    claimedAt: n(r.claimedAt),
    status: s(r.status),
    timeline: {
      L: r.timeline.map((e) => ({ M: { at: n(e.at), status: s(e.status), note: s(e.note) } })),
    },
    deliveries: { L: r.deliveries.map(s) },
    version: n(r.version),
    expiresAt: n(r.expiresAt),
  };
  if (r.messageId !== undefined) item.messageId = n(r.messageId);
  if (r.title) item.title = s(r.title);
  if (r.branch) item.branch = s(r.branch);
  if (r.link) item.link = s(r.link);
  return item;
}

function fromItem(item: Record<string, AttributeValue>): PrRecord {
  const str = (key: string) => item[key]?.S;
  const num = (key: string) => (item[key]?.N === undefined ? undefined : Number(item[key]?.N));
  return {
    key: str('pk') ?? '',
    repo: str('repo') ?? '',
    number: num('number') ?? 0,
    chatId: str('chatId') ?? '',
    bot: str('bot') === 'jarvis' ? 'jarvis' : 'default',
    messageId: num('messageId'),
    claimedAt: num('claimedAt') ?? 0,
    title: str('title'),
    branch: str('branch'),
    link: str('link'),
    status: (str('status') ?? 'open') as PrStatus,
    timeline: (item.timeline?.L ?? []).map((v) => ({
      at: Number(v.M?.at?.N ?? 0),
      status: (v.M?.status?.S ?? 'open') as PrStatus,
      note: v.M?.note?.S ?? '',
    })),
    deliveries: (item.deliveries?.L ?? []).flatMap((v) => (v.S ? [v.S] : [])),
    version: num('version') ?? 0,
    expiresAt: num('expiresAt') ?? 0,
  };
}

/* Runs a conditional write and turns a failed condition into false. */
async function conditionally(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return true;
  } catch (error) {
    if (error instanceof ConditionalCheckFailedException) return false;
    throw error;
  }
}

export async function getPr(key: string): Promise<PrRecord | undefined> {
  const response = await client.send(
    new GetItemCommand({ TableName: tableName(), Key: { pk: s(key) }, ConsistentRead: true }),
  );
  return response.Item ? fromItem(response.Item) : undefined;
}

/* Creates the record unless one exists. False means another event got there first. */
export function createPr(record: PrRecord): Promise<boolean> {
  return conditionally(() =>
    client.send(
      new PutItemCommand({
        TableName: tableName(),
        Item: toItem(record),
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    ),
  );
}

/* Fields an event changes. messageId and claimedAt are left alone, because
   setMessageId and takeClaim change them without bumping the version. */
const CONTENT_FIELDS = ['title', 'branch', 'link', 'status', 'timeline', 'deliveries', 'version', 'expiresAt'] as const;

/* Writes an event's changes if nobody changed the content since expectedVersion was read. */
export function replacePr(record: PrRecord, expectedVersion: number): Promise<boolean> {
  const item = toItem(record);
  const fields = CONTENT_FIELDS.filter((field) => item[field] !== undefined);
  const names: Record<string, string> = {};
  const values: Record<string, AttributeValue> = { ':expected': n(expectedVersion) };
  for (const field of fields) {
    names[`#${field}`] = field;
    values[`:${field}`] = item[field] as AttributeValue;
  }
  return conditionally(() =>
    client.send(
      new UpdateItemCommand({
        TableName: tableName(),
        Key: { pk: s(record.key) },
        UpdateExpression: `SET ${fields.map((field) => `#${field} = :${field}`).join(', ')}`,
        ConditionExpression: '#version = :expected',
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    ),
  );
}

/* Points the record at a newly sent message, if it still points where the caller
   last saw it (no message yet, or the one that could not be edited). */
export function setMessageId(key: string, messageId: number, previous: number | undefined): Promise<boolean> {
  return conditionally(() =>
    client.send(
      new UpdateItemCommand({
        TableName: tableName(),
        Key: { pk: s(key) },
        UpdateExpression: 'SET messageId = :id',
        ConditionExpression:
          previous === undefined ? 'attribute_exists(pk) AND attribute_not_exists(messageId)' : 'messageId = :previous',
        ExpressionAttributeValues:
          previous === undefined ? { ':id': n(messageId) } : { ':id': n(messageId), ':previous': n(previous) },
      }),
    ),
  );
}

/* Takes over sending the first message from a creator that never finished. */
export function takeClaim(key: string, staleClaimedAt: number, now: number): Promise<boolean> {
  return conditionally(() =>
    client.send(
      new UpdateItemCommand({
        TableName: tableName(),
        Key: { pk: s(key) },
        UpdateExpression: 'SET claimedAt = :now',
        ConditionExpression: 'claimedAt = :stale AND attribute_not_exists(messageId)',
        ExpressionAttributeValues: { ':now': n(now), ':stale': n(staleClaimedAt) },
      }),
    ),
  );
}
