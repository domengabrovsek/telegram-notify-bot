import { buildSecurityAlert, isAuthorized } from '@/auth/authorizer';
import { forgetParameter, getJarvisTarget, getTelegramConfig, JARVIS_PARAMETER } from '@/services/config';
import { sendMessage } from '@/services/telegram-client';
import { extractMessageText, parseAndValidateBody } from '@/validators/message-validator';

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

    if (body.bot === 'jarvis' && (await sentAsJarvis(messageText))) return;
    if (body.bot !== undefined && body.bot !== 'jarvis') {
      console.warn(`Unknown bot "${body.bot}", sending with the default bot`);
    }

    await sendMessage(messageText, body.chat_id, config.botToken);
    console.log(`Message sent successfully to chat ${body.chat_id}`);
    return;
  }

  console.error('No chat_id provided in request');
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
