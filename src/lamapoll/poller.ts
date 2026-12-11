// Regularly asks LamaPoll for new completed submissions of every started form and puts them in the queue.
import { formKey, type Store, type NewSignup } from "../core/store.ts";
import type { FormConfig, Settings, SettingsData } from "../core/settings.ts";
import type { ResultsOptions } from "./client.ts";
import { LamaPollClient } from "./client.ts";
import { buildQuestionMap, decodeAnswer, decodeRow } from "./questions.ts";
import type { CsvRow } from "../core/types.ts";
import { errorMessage, sleep } from "../core/util.ts";
import { NOTIFY_AFTER_FAILURES, type Notify } from "../mail/notifier.ts";

export interface ResultsSource {
  legacyResults(pollId: number, opts: ResultsOptions): Promise<CsvRow[]>;
}

export interface PollerDeps {
  store: Store;
  settings: Settings;
  createSource?: (s: SettingsData) => ResultsSource;
  notify?: Notify; // tells the admin when a form keeps failing
  now?: () => number;
}

export type PollResult = { pollId: number } & (
  | { status: "idle" }
  | { status: "ok"; added: number; fetched: number }
  | { status: "error"; error: string }
);

const DAY_MS = 86_400_000;
const OVERLAP_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 5 * 60_000;
const MAX_RUNNING = 4; // requests to LamaPoll at the same time (one per form at most)

/** Waits the interval, doubled per consecutive failure up to 5 minutes (never below the interval). */
export function pollWaitMs(intervalMs: number, failures: number): number {
  return Math.max(
    intervalMs,
    Math.min(intervalMs * 2 ** failures, MAX_BACKOFF_MS),
  );
}

const validEmail = (s: string): boolean =>
  /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s);

export class Poller {
  #d: Required<PollerDeps>;
  // Per form, in memory only: consecutive failures and when it is due again (after a restart all are due).
  // Kept per generation: pausing/resuming or removing/re-adding a form clears its backoff.
  #backoff = new Map<
    number,
    { gen: number; failures: number; dueAt: number }
  >();
  #running = new Map<number, Promise<PollResult>>(); // poll id -> its poll in progress

  constructor(deps: PollerDeps) {
    this.#d = {
      now: Date.now,
      notify: () => {},
      createSource: (s) =>
        new LamaPollClient({ baseUrl: s.baseUrl, apiKey: s.apiKey }),
      ...deps,
    };
  }

  #intervalMs(): number {
    return Math.max(5, this.#d.settings.get().pollIntervalSec) * 1000;
  }

  /** Polls until the signal is aborted. Settings are re-read every round, so UI changes apply live. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      this.#startDue();
      // Wake up when the next form is due or a running poll ends, but at least every interval
      // (a form may have been started).
      const wait = Math.min(
        this.#intervalMs(),
        this.nextDueMs() - this.#d.now(),
      );
      await Promise.race([
        sleep(Math.max(1000, wait), signal),
        ...this.#running.values(),
      ]);
    }
    await Promise.all(this.#running.values()); // nothing may write to the store after shutdown
  }

  /**
   * Polls the started forms whose time has come, each on its own: a slow or failing form (see pollWaitMs)
   * does not hold up the others. Resolves with the results of the polls started by this call.
   */
  pollDue(): Promise<PollResult[]> {
    return Promise.all(this.#startDue());
  }

  /** Starts a poll for every due form that has none running, at most MAX_RUNNING at once. */
  #startDue(): Promise<PollResult>[] {
    const started: Promise<PollResult>[] = [];
    for (const f of this.#d.settings.activeForms()) {
      if (this.#running.size >= MAX_RUNNING) break;
      if (
        this.#running.has(f.pollId) ||
        this.#backoffOf(f).dueAt > this.#d.now()
      )
        continue;
      started.push(this.#start(f));
    }
    return started;
  }

  /** The form's backoff, fresh (due now) if the form got a new generation since. */
  #backoffOf(f: FormConfig) {
    let b = this.#backoff.get(f.pollId);
    if (!b || b.gen !== f.gen) {
      b = { gen: f.gen, failures: 0, dueAt: 0 };
      this.#backoff.set(f.pollId, b);
    }
    return b;
  }

  /** Polls one form, registered in #running; afterwards updates its backoff. */
  #start(f: FormConfig): Promise<PollResult> {
    const id = f.pollId;
    const b = this.#backoffOf(f);
    const p = this.pollForm(id)
      .catch((err): PollResult => ({
        pollId: id,
        status: "error",
        error: errorMessage(err),
      }))
      .then((res) => {
        b.failures = res.status === "error" ? b.failures + 1 : 0;
        b.dueAt = this.#d.now() + pollWaitMs(this.#intervalMs(), b.failures);
        this.#running.delete(id);
        // Once per outage: when the form failed NOTIFY_AFTER_FAILURES times in a row.
        if (res.status === "error" && b.failures === NOTIFY_AFTER_FAILURES)
          this.#d.notify({
            key: `poll:${id}`,
            subject: `LamaPoll-Abruf für „${f.title}“ schlägt fehl`,
            text: [
              `Die Anmeldungen des Formulars „${f.title}“ (Umfrage ${id}) konnten ${b.failures} Mal hintereinander nicht von LamaPoll abgerufen werden.`,
              `Fehler: ${res.error}`,
              "",
              "lamamailer versucht es automatisch weiter. Häufige Ursachen: API-Schlüssel ungültig oder abgelaufen, LamaPoll nicht erreichbar.",
            ].join("\n"),
          });
        return res;
      });
    this.#running.set(id, p);
    return p;
  }

  /** When the next started form without a running poll is due (ms); now + interval if none is. */
  nextDueMs(): number {
    const due = this.#d.settings
      .activeForms()
      .filter((f) => !this.#running.has(f.pollId))
      .map((f) => this.#backoffOf(f).dueAt);
    return due.length ? Math.min(...due) : this.#d.now() + this.#intervalMs();
  }

  /** Polls every started form once, ignoring backoff; a form already being polled is not asked twice. */
  pollOnce(): Promise<PollResult[]> {
    return Promise.all(
      this.#d.settings
        .activeForms()
        .map((f) => this.#running.get(f.pollId) ?? this.#start(f)),
    );
  }

  async pollForm(pollId: number): Promise<PollResult> {
    const { store, settings } = this.#d;
    const s = settings.get();
    const f = s.forms.find((x) => x.pollId === pollId);
    if (!f || !f.enabled || !settings.isReady(f, s))
      return { pollId, status: "idle" };
    // Still the same started form, not paused or removed (and maybe re-added) in between?
    const current = () => settings.isCurrent(f);

    const started = this.#d.now();
    const wm = store.watermark(pollId);
    const firstRunDone = store.firstRunDone(pollId);

    // dateFrom: "date" mode sends a plain date one day back (covers time zones);
    // already known submissions are ignored by their unique key anyway.
    let dateFrom: string | undefined;
    if (wm !== null)
      dateFrom =
        s.dateFromFormat === "date"
          ? new Date(wm - DAY_MS).toISOString().slice(0, 10)
          : new Date(wm - OVERLAP_MS).toISOString();

    let rows: CsvRow[];
    try {
      rows = await this.#d
        .createSource(s)
        .legacyResults(pollId, { dateFrom, lang: s.lang || undefined });
    } catch (err) {
      const error = errorMessage(err);
      if (current())
        store.setKv(
          formKey("last_poll", pollId),
          JSON.stringify({ at: started, ok: false, error }),
        );
      return { pollId, status: "error", error };
    }
    // The admin may have removed, paused or re-added the form while the request was running: then the
    // result (and firstRunDone/sendExisting read above) belongs to an old form, drop it. Nothing awaits
    // between this check and addSignups, so it cannot change in between.
    if (!current()) return { pollId, status: "idle" };

    const map = buildQuestionMap(f.questions, s.lang || "de");
    const items: NewSignup[] = [];
    for (const row of rows) {
      const id = (row.vID ?? "").trim();
      if (!id) continue;
      if ("vCOMPLETED" in row && row.vCOMPLETED !== "1") continue; // only finished signups

      const email = (row[f.emailVar] ?? "").trim();
      const { answers, fields } = decodeRow(row, map);
      const part = (v: string) => (v ? decodeAnswer(v, row[v], map) : "");
      const firstName = part(f.firstNameVar),
        lastName = part(f.lastNameVar);
      const item: NewSignup = {
        key: `id:${id}`,
        email,
        name: [firstName, lastName].filter(Boolean).join(" "),
        fields: { answers, fields, firstName, lastName },
        status: "pending",
      };
      if (!validEmail(email)) {
        item.status = "failed";
        item.error = "ungültige oder fehlende E-Mail-Adresse";
      } else if (!firstRunDone && !f.sendExisting) {
        item.status = "skipped";
        item.error = "war schon vor dem ersten Start vorhanden";
      }
      items.push(item);
    }

    const added = store.addSignups(pollId, items, started, started);
    store.setKv(
      formKey("last_poll", pollId),
      JSON.stringify({ at: started, ok: true, added, fetched: rows.length }),
    );
    return { pollId, status: "ok", added, fetched: rows.length };
  }
}
