// Tells the admin (settings.adminEmail) when signup mails or LamaPoll requests keep failing.
// Sent directly over SMTP, not through the queue. Best effort: when SMTP itself is down, the notice
// fails too and is only logged.
import type { Settings } from "../core/settings.ts";
import type { Mailer } from "./mailer.ts";
import { escapeHtml } from "./template.ts";
import { errorMessage } from "../core/util.ts";

/** Failed tries (of one mail, or in a row for one form) after which the admin is told. */
export const NOTIFY_AFTER_FAILURES = 2;
const COOLDOWN_MS = 3_600_000; // at most one notice per key and hour

export interface Notice {
  key: string; // what failed, e.g. "mail" or "poll:42": the cooldown is per key
  subject: string;
  text: string; // plain text
}
/** Fire and forget: never throws, never waits for SMTP. */
export type Notify = (n: Notice) => void;

export interface NotifierDeps {
  settings: Settings;
  getMailer: () => Mailer;
  now?: () => number;
}

export class Notifier {
  #d: Required<NotifierDeps>;
  #lastSent = new Map<string, number>(); // key -> when; in memory only
  constructor(deps: NotifierDeps) {
    this.#d = { now: Date.now, ...deps };
  }

  /** Sends the notice unless no admin address is set or the key had one within the hour. True if sent. */
  async notify(n: Notice): Promise<boolean> {
    const to = this.#d.settings.get().adminEmail;
    if (!to) return false;
    const now = this.#d.now();
    const last = this.#lastSent.get(n.key);
    if (last !== undefined && now - last < COOLDOWN_MS) return false;
    this.#lastSent.set(n.key, now); // before sending: a failing SMTP server is not asked again each time
    const subject = `lamamailer: ${n.subject}`
      .split(/\s+/)
      .filter(Boolean)
      .join(" "); // one line: no header injection
    try {
      await this.#d.getMailer().send({
        to,
        toName: "",
        subject,
        text: n.text,
        html: `<div style="font-family:Arial,Helvetica,sans-serif;">${escapeHtml(n.text).replace(/\r?\n/g, "<br>")}</div>`,
      });
      return true;
    } catch (err) {
      console.error(`admin notice failed (${subject}):`, errorMessage(err));
      return false;
    }
  }
}
