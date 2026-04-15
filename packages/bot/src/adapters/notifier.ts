import type { LogAdapter } from "../domain/log";

/**
 * Minimal notification adapter. Fire-and-forget: never throws — a failed
 * notification must never crash the bot or block a trading path.
 */
export type NotifierAdapter = {
  /** Send a message. Silent no-op if the notifier is disabled. */
  notify(message: string): Promise<void>;
};

/**
 * No-op notifier — used when Telegram env vars are absent so dev/test runs
 * and CI don't need to configure notifications.
 */
export function createNoopNotifier(): NotifierAdapter {
  return {
    async notify(): Promise<void> {
      // intentionally empty
    },
  };
}

/**
 * Telegram notifier. Sends messages via the Bot API `sendMessage` endpoint.
 *
 * Uses `parse_mode: "HTML"` so we can render bold/italic in alerts.
 * `disable_web_page_preview` keeps messages compact.
 */
export function createTelegramNotifier({
  botToken,
  chatId,
  log,
}: {
  botToken: string;
  chatId: string;
  log: LogAdapter;
}): NotifierAdapter {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;

  return {
    async notify(message: string): Promise<void> {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: message,
            parse_mode: "HTML",
            disable_web_page_preview: true,
          }),
        });
        if (!res.ok) {
          const body = await res.text();
          log.warn(
            { status: res.status, body: body.slice(0, 200) },
            "Telegram notify failed (non-2xx)",
          );
        }
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        log.warn({ error }, "Telegram notify threw");
      }
    },
  };
}

/**
 * Factory that returns a Telegram notifier when both env vars are present,
 * or a no-op notifier otherwise.
 */
export function createNotifierFromEnv(log: LogAdapter): NotifierAdapter {
  const botToken = process.env["TELEGRAM_BOT_TOKEN"];
  const chatId = process.env["TELEGRAM_CHAT_ID"];
  if (
    botToken !== undefined &&
    botToken !== "" &&
    chatId !== undefined &&
    chatId !== ""
  ) {
    log.info({ chatId }, "Telegram notifier enabled");
    // botToken/chatId are narrowed to string here.
    return createTelegramNotifier({ botToken, chatId, log });
  }
  log.info({}, "Telegram notifier disabled (missing TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)");
  return createNoopNotifier();
}
