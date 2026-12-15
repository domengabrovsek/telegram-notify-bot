import { setTimeout as sleep } from 'node:timers/promises';

const MAX_RETRIES = 2;
const BASE_BACKOFF_MS = 500;
const REQUEST_TIMEOUT_MS = 4000;
const MAX_MESSAGE_LENGTH = 4096;

/* Telegram answered with an error it will repeat on retry. The description is
   Telegram's own text, safe to log; the token only ever sits in the URL. */
export class TelegramError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
    readonly description: string,
  ) {
    super(message);
    this.name = 'TelegramError';
  }
}

function isRetryable(statusCode: number): boolean {
  return statusCode === 429 || statusCode >= 500;
}

/* Calls one Bot API method with exponential backoff on 429, 5xx and network errors.
   Uses POST with a JSON body to keep the bot token out of query parameters. */
async function callTelegram(
  method: string,
  payload: Record<string, unknown>,
  botToken: string,
  failure: string,
): Promise<unknown> {
  if (!botToken) {
    throw new Error('Bot token is not provided');
  }

  const url = `https://api.telegram.org/bot${botToken}/${method}`;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      const responseBody = ((await response.json().catch(() => ({}))) ?? {}) as Record<string, unknown>;

      if (response.status === 200) {
        return responseBody.result;
      }

      const errorDescription = (responseBody.description as string) || 'Unknown error';

      if (isRetryable(response.status) && attempt < MAX_RETRIES) {
        const retryAfter =
          response.status === 429 && typeof responseBody.retry_after === 'number'
            ? responseBody.retry_after * 1000
            : BASE_BACKOFF_MS * 2 ** attempt;
        console.warn(
          `Telegram ${method} returned ${response.status}, retrying in ${retryAfter}ms (attempt ${attempt + 1}/${MAX_RETRIES})`,
        );
        await sleep(retryAfter);
        continue;
      }

      console.error('Telegram call failed');
      /* The status and Telegram's reason travel in the message, which callers log. */
      throw new TelegramError(
        `${failure}: HTTP ${response.status} (${errorDescription})`,
        response.status,
        errorDescription,
      );
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      lastError = error instanceof Error ? error : new Error('Unknown error');

      if (attempt < MAX_RETRIES) {
        const backoff = BASE_BACKOFF_MS * 2 ** attempt;
        console.warn(
          `Network error calling Telegram ${method}, retrying in ${backoff}ms (attempt ${attempt + 1}/${MAX_RETRIES}):`,
          lastError.message,
        );
        await sleep(backoff);
        continue;
      }

      console.error('Error calling Telegram, giving up');
    }
  }

  throw lastError ?? new Error(failure);
}

function checkText(text: string): void {
  if (text.length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Message too long: ${text.length} chars exceeds ${MAX_MESSAGE_LENGTH} limit`);
  }
}

/* Sends a plain-text message and returns its message id, or undefined when there
   was no text to send. */
export async function sendMessage(text: string, chatId: string, botToken: string): Promise<number | undefined> {
  if (!text || typeof text !== 'string') return undefined;
  checkText(text);

  if (!chatId) {
    throw new Error('chat_id is required');
  }

  const result = (await callTelegram('sendMessage', { chat_id: chatId, text }, botToken, 'Failed to send message')) as
    | { message_id?: unknown }
    | undefined;
  return typeof result?.message_id === 'number' ? result.message_id : undefined;
}

/* Replaces the text of a message this bot sent. Telegram's "message is not modified"
   means the text is already right, so it counts as success. */
export async function editMessageText(
  text: string,
  chatId: string,
  messageId: number,
  botToken: string,
): Promise<void> {
  checkText(text);
  try {
    await callTelegram(
      'editMessageText',
      { chat_id: chatId, message_id: messageId, text },
      botToken,
      'Failed to edit message',
    );
  } catch (error) {
    if (error instanceof TelegramError && error.description.includes('message is not modified')) return;
    throw error;
  }
}

/* Sets the bot's single reaction on a message, replacing any earlier one. */
export async function setMessageReaction(
  emoji: string,
  chatId: string,
  messageId: number,
  botToken: string,
): Promise<void> {
  await callTelegram(
    'setMessageReaction',
    { chat_id: chatId, message_id: messageId, reaction: [{ type: 'emoji', emoji }] },
    botToken,
    'Failed to set reaction',
  );
}
