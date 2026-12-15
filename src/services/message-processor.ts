import { buildSecurityAlert, isAuthorized } from '@/auth/authorizer';
import { forgetParameter, getJarvisTarget, getTelegramConfig, JARVIS_PARAMETER } from '@/services/config';
import { attachToPr } from '@/services/pr-thread';
import { sendMessage } from '@/services/telegram-client';
import {
  extractMessageText,
  extractPrReference,
  type PrReference,
  parseAndValidateBody,
} from '@/validators/message-validator';

/* Processes a single raw message body from a Function URL request.
   Handles both Telegram webhook updates and direct API calls. */
export async function processMessage(rawBody: string): Promise<void> {
  const config = await getTelegramConfig();
  const body = parseAndValidateBody(rawBody);
  const messageText = extractMessageText(body);

  if (!messageText) {
    console.warn('No valid text message found in request');
    return;
  }

  const authorizedChatIds = [config.adminChatId, ...config.additionalChatIds];

  // Telegram webhook update - never echo back, only alert on unauthorized access
  if (body.message.chat?.id) {
    const chatId = body.message.chat.id.toString();

    if (!isAuthorized(chatId, authorizedChatIds)) {
      console.warn(`Unauthorized webhook from chat ID: ${chatId}`);
      const alert = buildSecurityAlert('webhook', chatId, body.message.text, body.message.from);

      try {
        await sendMessage(alert, config.adminChatId, config.botToken);
      } catch (error) {
        console.error('Failed to send security alert:', error);
      }
    }

    return;
  }

  // Direct API call - requires explicit chat_id
  if (body.chat_id) {
    if (!isAuthorized(body.chat_id, authorizedChatIds)) {
      console.warn(`Unauthorized API call for chat ID: ${body.chat_id}`);
      const alert = buildSecurityAlert('api', body.chat_id, body.message.text);

      try {
        await sendMessage(alert, config.adminChatId, config.botToken);
      } catch (error) {
        console.error('Failed to send security alert:', error);
      }

      return;
    }

    const prReference = extractPrReference(body);
    if (prReference && (await attachedToPr(prReference, body.chat_id))) return;
    if (!prReference && (body.pr !== undefined || body.state !== undefined)) {
      console.warn('Ignoring a malformed pr reference, sending as a normal message');
    }

    if (body.bot === 'jarvis' && (await sentAsJarvis(messageText))) return;
    if (body.bot !== undefined && body.bot !== 'jarvis') {
      console.warn('Unknown bot requested, sending with the default bot');
    }

    await sendMessage(messageText, body.chat_id, config.botToken);
    console.log('Message sent successfully');
    return;
  }

  console.error('No chat_id provided in request');
}

const DEPLOY_NOTES: Record<PrReference['state'], string> = {
  deploying: 'Deploy started',
  deployed: 'Deployed',
  deploy_failed: 'Deploy failed',
};

/* Adds a deploy result to the PR's message. False when the PR has no message in
   this chat or the attach fails, so the caller sends the notice as usual. */
async function attachedToPr(reference: PrReference, chatId: string): Promise<boolean> {
  try {
    const outcome = await attachToPr(
      { repo: reference.repo, number: reference.number, status: reference.state, note: DEPLOY_NOTES[reference.state] },
      chatId,
    );
    if (outcome === 'missing') return false;
    console.log('Deploy result attached to PR message');
    return true;
  } catch (error) {
    console.error(
      'Failed to attach deploy result to PR message, sending it instead:',
      error instanceof Error ? error.message : 'Unknown error',
    );
    return false;
  }
}

/* Sends through the Jarvis bot. On any failure it forgets the cached token, so a
   rotated one is read on the next call, and returns false so the caller falls back to
   the default bot and the message still arrives. */
async function sentAsJarvis(text: string): Promise<boolean> {
  try {
    const target = await getJarvisTarget();
    await sendMessage(text, target.chatId, target.botToken);
    console.log('Message sent as Jarvis');
    return true;
  } catch (error) {
    /* The name only: sendMessage already logged Telegram's answer. */
    console.error(
      `Jarvis send failed (${error instanceof Error ? error.name : 'unknown'}), falling back to the default bot`,
    );
    forgetParameter(JARVIS_PARAMETER);
    return false;
  }
}
