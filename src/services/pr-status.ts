/* The state of one PR's Telegram message: its status, the reaction that shows it,
   and the text the message is edited to. Pure, so every rule lives here. */

export type PrStatus =
  | 'open'
  | 'needs_you'
  | 'approved'
  | 'merged'
  | 'closed'
  | 'deploying'
  | 'deployed'
  | 'deploy_failed';

/* Bots may set one reaction per message, and only from Telegram's ReactionTypeEmoji
   list, which has no ✅ or 🟣. ✍ must stay U+270D without a variation selector. */
export const REACTIONS: Record<PrStatus, string> = {
  open: '👀',
  needs_you: '✍',
  approved: '👍',
  merged: '🎉',
  closed: '👎',
  deploying: '⚡',
  deployed: '🏆',
  deploy_failed: '😱',
};

const LABELS: Record<PrStatus, string> = {
  open: 'In review',
  needs_you: 'Needs you',
  approved: 'Ready to merge',
  merged: 'Merged',
  closed: 'Closed',
  deploying: 'Deploying',
  deployed: 'Deployed',
  deploy_failed: 'Deploy failed',
};

export interface TimelineEntry {
  at: number;
  status: PrStatus;
  note: string;
}

export interface PrView {
  repo: string;
  number: number;
  status: PrStatus;
  title?: string | undefined;
  branch?: string | undefined;
  link?: string | undefined;
  timeline: TimelineEntry[];
}

const MERGED_FAMILY: PrStatus[] = ['merged', 'deploying', 'deployed', 'deploy_failed'];
const MAX_TITLE_LENGTH = 200;
const MAX_MESSAGE_LENGTH = 4096;

export function isMerged(status: PrStatus): boolean {
  return MERGED_FAMILY.includes(status);
}

/* The status after an event. Webhooks arrive out of order and get redelivered, so
   a late "opened" must not undo a review. Only a deploy moves a merged PR, and a
   deploy moves nothing else, because the direct API that reports it is guarded
   by a chat id, not a secret. */
export function nextStatus(current: PrStatus | undefined, event: PrStatus): PrStatus {
  if (current === undefined) return event;
  const deploy = event === 'deploying' || event === 'deployed' || event === 'deploy_failed';
  if (isMerged(current)) return deploy ? event : current;
  if (deploy) return current;
  if (event === 'open') return current === 'closed' ? 'open' : current;
  if (current === 'closed') return current;
  return event;
}

const timeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Ljubljana',
  day: 'numeric',
  month: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function formatTime(at: number): string {
  const parts = Object.fromEntries(timeFormat.formatToParts(new Date(at)).map((p) => [p.type, p.value]));
  return `${parts.day} ${parts.month} ${parts.hour}:${parts.minute}`;
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/* Plain text, sent without parse_mode, so titles and comments need no escaping. */
export function renderPrMessage(view: PrView): string {
  const head = [`${REACTIONS[view.status]} ${LABELS[view.status]}`, ''];
  if (view.title) head.push(`📝 ${clip(view.title, MAX_TITLE_LENGTH)}`);
  if (view.branch) head.push(`🌿 ${view.branch}`);
  head.push(`📦 ${view.repo} #${view.number}`);
  if (view.link) head.push(`🔗 ${view.link}`);

  const timeline = view.timeline.map((e) => `${formatTime(e.at)} ${REACTIONS[e.status]} ${e.note}`);
  const lines = timeline.length > 0 ? [...head, '', ...timeline] : head;
  return clip(lines.join('\n'), MAX_MESSAGE_LENGTH);
}
