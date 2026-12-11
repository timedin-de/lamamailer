// Works through the queue: claim a row, render the mail, send it, record the outcome.
import type { Store, Signup } from "../core/store.ts";
import { mailTemplateOf, type Settings } from "../core/settings.ts";
import type { Mailer } from "./mailer.ts";
import { renderMail, type MailContext } from "./template.ts";
import { errorMessage, sleep } from "../core/util.ts";
import { NOTIFY_AFTER_FAILURES, type Notify } from "./notifier.ts";

export interface SenderDeps {
  store: Store;
  settings: Settings;
  getMailer: () => Mailer; // resolved per mail, so SMTP changes in the UI apply immediately
  notify?: Notify; // tells the admin when a mail keeps failing
  now?: () => number;
}

/** 30s, 1m, 2m, 4m, ... capped at 30 minutes. */
export function backoffMs(attempt: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempt - 1), 30 * 60_000);
}

export function contextOf(s: Signup, siteUrl: string): MailContext {
  return {
    name: s.name,
    email: s.email,
    siteUrl,
    firstName: s.fields.firstName ?? "",
    lastName: s.fields.lastName ?? "",
    answers: s.fields.answers ?? [],
    fields: s.fields.fields ?? {},
  };
}

export class Sender {
  #d: Required<SenderDeps>;
  // A failure is usually the server (rate limit, outage), not the row: pause the whole queue instead
  // of hammering it with the next rows. In memory only; after a restart the first failure pauses again.
  #failStreak = 0;
  #pausedUntil = 0;
  constructor(deps: SenderDeps) {
    this.#d = { now: Date.now, notify: () => {}, ...deps };
  }

  /** Sends until the signal is aborted. Waits 1/ratePerSec between mails, 1s when idle. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let did = false;
      try {
        did = await this.sendNext();
      } catch (err) {
        console.error("sender error:", err);
      }
      const rate = Math.max(0.1, this.#d.settings.get().ratePerSec);
      await sleep(did ? 1000 / rate : 1000, signal);
    }
  }

  /** Handles one due row. Returns false if there was nothing to do. */
  async sendNext(): Promise<boolean> {
    const { store, settings } = this.#d;
    const s = settings.get();
    const started = settings.startedForms(s);
    if (started.length === 0) return false;

    const now = this.#d.now();
    if (now < this.#pausedUntil) return false;
    // Only rows of started forms; the row is now "sending".
    const row = store.claim(
      now,
      started.map((f) => f.pollId),
    );
    if (!row) return false;
    const form = started.find((f) => f.pollId === row.pollId)!;

    if (s.perAddressCap > 0) {
      // The claimed row itself counts as one, hence ">" and not ">=".
      if (store.sentSince(row.email, now - 3_600_000) > s.perAddressCap) {
        store.markFinal(
          row.id,
          "skipped",
          `mehr als ${s.perAddressCap} Mails/Stunde an diese Adresse`,
        );
        return true;
      }
    }

    const { subject, body } = mailTemplateOf(s, form);
    const mail = renderMail(subject, body, contextOf(row, s.siteUrl));
    try {
      await this.#d.getMailer().send({
        to: row.email,
        toName: row.name,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
      });
    } catch (err) {
      const message = errorMessage(err);
      const failedAt = this.#d.now(); // a send can take longer than the first backoff
      if (row.attempts >= s.maxAttempts)
        store.markFinal(row.id, "failed", message);
      else store.markRetry(row.id, failedAt + backoffMs(row.attempts), message);
      this.#pausedUntil = failedAt + backoffMs(++this.#failStreak);
      // Once per mail: at its second failed try (or its last, if it has only one).
      if (row.attempts === Math.min(NOTIFY_AFTER_FAILURES, s.maxAttempts)) {
        const final = row.attempts >= s.maxAttempts;
        this.#d.notify({
          key: "mail",
          subject: `Bestätigungsmail konnte nicht gesendet werden`,
          text: [
            `Die Bestätigungsmail an ${row.email} (Formular „${form.title}“) ist ${row.attempts} von ${s.maxAttempts} Mal fehlgeschlagen.`,
            `Fehler: ${message}`,
            final
              ? "Es gibt keine weiteren Versuche; die Mail steht auf „fehlgeschlagen“."
              : "Der Versand wird automatisch weiter versucht.",
            "",
            "Weitere Fehler beim Versand werden höchstens einmal pro Stunde gemeldet. Details stehen in der Übersicht von lamamailer.",
          ].join("\n"),
        });
      }
      return true;
    }
    this.#failStreak = 0;
    store.markSent(row.id, this.#d.now());
    return true;
  }
}
