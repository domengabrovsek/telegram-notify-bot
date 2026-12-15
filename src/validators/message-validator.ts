import type { TelegramMessage } from '@/types';

const MAX_BODY_LENGTH = 10_000;

export function parseAndValidateBody(rawBody: string): TelegramMessage {
  if (!rawBody || typeof rawBody !== 'string') {
    throw new Error('Invalid message body: expected a non-empty string');
  }

  if (rawBody.length > MAX_BODY_LENGTH) {
    throw new Error(`Message body too large: ${rawBody.length} chars exceeds ${MAX_BODY_LENGTH} limit`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new Error('Invalid JSON in request body');
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !('message' in parsed) ||
    !parsed.message ||
    typeof parsed.message !== 'object'
  ) {
    throw new Error('Invalid message structure: missing "message" field');
  }

  return parsed as TelegramMessage;
}

export function extractMessageText(body: TelegramMessage): string | null {
  if (!body.message?.text || typeof body.message.text !== 'string') {
    return null;
  }

  const trimmed = body.message.text.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export type DeployState = 'deploying' | 'deployed' | 'deploy_failed';

export interface PrReference {
  repo: string;
  number: number;
  state: DeployState;
}

const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const DEPLOY_STATES: readonly string[] = ['deploying', 'deployed', 'deploy_failed'];

/* Reads the optional { pr: { repo, number }, state } that attaches a deploy result
   to a PR's message. Anything malformed yields null, so the call sends as usual. */
export function extractPrReference(body: TelegramMessage): PrReference | null {
  const { pr, state } = body;
  if (pr === undefined && state === undefined) return null;
  if (!pr || typeof pr !== 'object' || typeof state !== 'string' || !DEPLOY_STATES.includes(state)) return null;

  const { repo, number } = pr as { repo?: unknown; number?: unknown };
  if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) return null;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) return null;

  return { repo, number, state: state as DeployState };
}
