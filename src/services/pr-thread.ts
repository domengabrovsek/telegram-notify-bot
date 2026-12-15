import { getJarvisTarget, getTelegramConfig } from '@/services/config';
import { isMerged, nextStatus, type PrStatus, REACTIONS, renderPrMessage } from '@/services/pr-status';
import {
  type BotName,
  createPr,
  getPr,
  type PrRecord,
  prKey,
  replacePr,
  setMessageId,
  takeClaim,
} from '@/services/pr-store';
import { editMessageText, sendMessage, setMessageReaction, TelegramError } from '@/services/telegram-client';

/* Keeps one Telegram message per PR. An event is first committed to the store,
   then the message is edited to match the committed state. Writes are conditional,
   so concurrent webhooks never lose an event and only one of them sends the post. */

export interface PrEventInput {
  repo: string;
  number: number;
  status: PrStatus;
  note: string;
  title?: string | undefined;
  branch?: string | undefined;
  link?: string | undefined;
  /* GitHub's delivery id, so a redelivered webhook adds nothing twice. */
  deliveryId?: string | undefined;
}

export interface PostTarget {
  chatId: string;
  bot: BotName;
}

export type PrOutcome = 'sent' | 'edited' | 'pending' | 'missing';

const TTL_SECONDS = 60 * 24 * 60 * 60;
const MAX_TIMELINE = 20;
const MAX_DELIVERIES = 50;
const MAX_WRITE_ATTEMPTS = 5;
const MAX_CONVERGE_ROUNDS = 3;
/* Longer than the Lambda timeout, so a claim this old belongs to a dead invocation. */
const CLAIM_TIMEOUT_MS = 30_000;

function expiresAt(now: number): number {
  return Math.floor(now / 1000) + TTL_SECONDS;
}

function withEvent(record: PrRecord, input: PrEventInput, now: number): PrRecord {
  return {
    ...record,
    title: input.title ?? record.title,
    branch: input.branch ?? record.branch,
    link: input.link ?? record.link,
    status: nextStatus(record.status, input.status),
    timeline: [...record.timeline, { at: now, status: input.status, note: input.note }].slice(-MAX_TIMELINE),
    deliveries: input.deliveryId ? [...record.deliveries, input.deliveryId].slice(-MAX_DELIVERIES) : record.deliveries,
    version: record.version + 1,
    expiresAt: expiresAt(now),
  };
}

function freshRecord(input: PrEventInput, target: PostTarget, now: number): PrRecord {
  const empty: PrRecord = {
    key: prKey(input.repo, input.number),
    repo: input.repo,
    number: input.number,
    chatId: target.chatId,
    bot: target.bot,
    claimedAt: now,
    status: input.status,
    timeline: [],
    deliveries: [],
    version: 0,
    expiresAt: expiresAt(now),
  };
  return withEvent(empty, input, now);
}

interface Committed {
  record: PrRecord;
  created: boolean;
}

/* Writes the event with optimistic concurrency. Returns undefined only when the PR
   has no record and the caller asked not to create one. */
async function commit(input: PrEventInput, target: PostTarget | undefined): Promise<Committed | undefined> {
  const key = prKey(input.repo, input.number);
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const current = await getPr(key);

    if (!current) {
      if (!target) return undefined;
      const record = freshRecord(input, target, now);
      if (await createPr(record)) return { record, created: true };
      continue;
    }

    if (input.deliveryId && current.deliveries.includes(input.deliveryId)) {
      return { record: current, created: false };
    }
    /* Events without a delivery id come from the direct API; a repeat of the
       last entry adds nothing and must not push real events out of the timeline. */
    const last = current.timeline.at(-1);
    if (!input.deliveryId && last?.status === input.status && last.note === input.note) {
      return { record: current, created: false };
    }

    const record = withEvent(current, input, now);
    if (await replacePr(record, current.version)) return { record, created: false };
  }
  throw new Error(`Gave up writing ${key} after ${MAX_WRITE_ATTEMPTS} conflicting attempts`);
}

async function tokenFor(bot: BotName): Promise<string> {
  if (bot === 'jarvis') return (await getJarvisTarget()).botToken;
  return (await getTelegramConfig()).botToken;
}

/* The reaction is decoration: a failure is logged and the edit still counts. */
async function react(record: PrRecord, messageId: number, token: string): Promise<void> {
  try {
    await setMessageReaction(REACTIONS[record.status], record.chatId, messageId, token);
  } catch (error) {
    console.warn('Failed to set PR reaction:', error instanceof Error ? error.message : 'Unknown error');
  }
}

/* Sends a fresh post and points the record at it. */
async function post(record: PrRecord, token: string, previous: number | undefined): Promise<number> {
  const messageId = await sendMessage(renderPrMessage(record), record.chatId, token);
  if (messageId === undefined) throw new Error('Telegram returned no message id');
  if (!(await setMessageId(record.key, messageId, previous))) {
    console.warn(`Another invocation already replaced the message for ${record.key}`);
  }
  await react(record, messageId, token);
  return messageId;
}

/* Edits the message to the record. Any 400 other than "not modified" means the
   message is gone or no longer editable, so a new one replaces it. */
async function edit(record: PrRecord, messageId: number, token: string): Promise<number> {
  try {
    await editMessageText(renderPrMessage(record), record.chatId, messageId, token);
  } catch (error) {
    if (!(error instanceof TelegramError) || error.statusCode !== 400) throw error;
    console.warn(`PR message for ${record.key} cannot be edited (${error.description}), sending a new one`);
    return post(record, token, messageId);
  }
  await react(record, messageId, token);
  return messageId;
}

/* Telegram applies concurrent edits in any order, so after editing, re-read and
   edit again until the message shows the newest version. */
async function converge(rendered: PrRecord, messageId: number, token: string): Promise<void> {
  let version = rendered.version;
  let current = messageId;
  for (let round = 0; round < MAX_CONVERGE_ROUNDS; round++) {
    const latest = await getPr(rendered.key);
    if (!latest || latest.version === version) return;
    if (latest.messageId !== undefined && latest.messageId !== current) return;
    current = await edit(latest, current, token);
    version = latest.version;
  }
}

async function sync({ record, created }: Committed): Promise<PrOutcome> {
  let messageId = record.messageId;

  if (messageId === undefined && !created) {
    /* The creator is still sending and re-reads once it has, so it shows this event too. */
    if (Date.now() - record.claimedAt < CLAIM_TIMEOUT_MS) return 'pending';
    if (!(await takeClaim(record.key, record.claimedAt, Date.now()))) return 'pending';
  }

  const token = await tokenFor(record.bot);

  if (messageId === undefined) {
    messageId = await post(record, token, undefined);
    await converge(record, messageId, token);
    return 'sent';
  }

  messageId = await edit(record, messageId, token);
  await converge(record, messageId, token);
  return 'edited';
}

/* Records a PR event, creating the PR's message in target's chat when there is none. */
export async function applyPrEvent(input: PrEventInput, target: PostTarget): Promise<PrOutcome> {
  const committed = await commit(input, target);
  if (!committed) return 'missing';
  return sync(committed);
}

/* Records a deploy only on a merged PR that already has a message in chatId.
   'missing' tells the caller to send its own message instead. */
export async function attachToPr(input: PrEventInput, chatId: string): Promise<PrOutcome> {
  const existing = await getPr(prKey(input.repo, input.number));
  if (!existing || existing.chatId !== chatId || !isMerged(existing.status)) return 'missing';
  const committed = await commit(input, undefined);
  if (!committed) return 'missing';
  return sync(committed);
}
