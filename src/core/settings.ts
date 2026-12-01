// Every setting is edited in the admin UI and stored as one JSON document in the database.
import type { Store } from "./store.ts";
import type { LamaQuestion } from "./types.ts";
import { DEFAULT_BODY, DEFAULT_SUBJECT } from "../mail/template.ts";

/** A mail text (subject + HTML body with placeholders) that one or more forms send. */
export interface MailTemplate {
  id: number;
  name: string; // shown in the admin UI only
  subject: string;
  body: string;
}

/** One LamaPoll form (poll) the mailer watches, with its own fields, mail template and start/pause state. */
export interface FormConfig {
  pollId: number;
  title: string; // the poll's name (never its public title)
  emailVar: string; // variable holding the e-mail address, e.g. "V76"
  firstNameVar: string;
  lastNameVar: string;
  questions: LamaQuestion[]; // cached question definitions of this poll
  templateId: number | null; // null: whatever the default template is (see mailTemplateOf)
  enabled: boolean;
  sendExisting: boolean; // mail signups that already exist when this form is first started
  // Changes when the form is added and whenever it is started or paused (never reused). A poll result is only
  // stored if the generation is still the one the poll started with (see Poller.pollForm).
  gen: number;
}

export interface SettingsData {
  // LamaPoll
  apiKey: string;
  baseUrl: string;
  lang: string; // language used for question texts and answer labels
  dateFromFormat: "date" | "datetime"; // how dateFrom is sent to the API (default: a plain date)
  pollIntervalSec: number;
  forms: FormConfig[];
  // Mail templates
  templates: MailTemplate[];
  defaultTemplateId: number;
  nextTemplateId: number; // ids are never reused
  nextFormGen: number; // see FormConfig.gen
  // SMTP
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: "starttls" | "tls" | "none";
  smtpUser: string;
  smtpPassword: string;
  fromEmail: string;
  fromName: string;
  replyTo: string;
  siteUrl: string;
  // Sending
  ratePerSec: number;
  maxAttempts: number;
  perAddressCap: number; // max mails per address per hour (over all forms), 0 = unlimited
}

export const DEFAULTS: SettingsData = {
  apiKey: "",
  baseUrl: "https://app.lamapoll.de/api/v2",
  lang: "de",
  dateFromFormat: "date",
  pollIntervalSec: 20,
  forms: [],
  templates: [
    { id: 1, name: "Standard", subject: DEFAULT_SUBJECT, body: DEFAULT_BODY },
  ],
  defaultTemplateId: 1,
  nextTemplateId: 2,
  nextFormGen: 1,
  smtpHost: "",
  smtpPort: 587,
  smtpSecurity: "starttls",
  smtpUser: "",
  smtpPassword: "",
  fromEmail: "",
  fromName: "",
  replyTo: "",
  siteUrl: "",
  ratePerSec: 5,
  maxAttempts: 5,
  perAddressCap: 5,
};

const templateById = (s: SettingsData, id: number | null) =>
  s.templates.find((t) => t.id === id);

/** The default template (the first one if the default id is somehow unknown). */
export function defaultTemplate(s: SettingsData): MailTemplate {
  return templateById(s, s.defaultTemplateId) ?? s.templates[0];
}

/** The template a form's mails use: its chosen one, else the default. */
export function mailTemplateOf(s: SettingsData, f: FormConfig): MailTemplate {
  return templateById(s, f.templateId) ?? defaultTemplate(s);
}

/** A freshly added form: no fields chosen yet (unless given), uses the default template, not started. */
export function newForm(
  pollId: number,
  title: string,
  questions: LamaQuestion[],
  fields: Partial<
    Pick<FormConfig, "emailVar" | "firstNameVar" | "lastNameVar">
  > = {},
): FormConfig {
  return {
    pollId,
    title: title || `Umfrage ${pollId}`,
    emailVar: "",
    firstNameVar: "",
    lastNameVar: "",
    questions,
    templateId: null,
    enabled: false,
    sendExisting: false,
    gen: 0, // addForm gives it a fresh one
    ...fields,
  };
}

// Settings of 1.1 (one poll) that now live in a form.
const LEGACY_KEYS = [
  "pollId",
  "pollTitle",
  "emailVar",
  "firstNameVar",
  "lastNameVar",
  "questions",
  "subject",
  "body",
  "enabled",
  "sendExisting",
] as const;
type LegacySettings = Partial<Omit<FormConfig, "pollId" | "title">> & {
  pollId?: number | null;
  pollTitle?: string;
  subject?: string;
  body?: string;
};

/**
 * Turns 1.1 settings (one poll at the top level) into one form; null if there is nothing to migrate.
 * The old mail text becomes the default template, which the form uses, so mails stay the same.
 */
function migrateLegacy(
  raw: Record<string, unknown>,
): Record<string, unknown> | null {
  if ("forms" in raw || !LEGACY_KEYS.some((k) => k in raw)) return null;
  const old = raw as LegacySettings;
  const rest: Record<string, unknown> = { ...raw };
  for (const k of LEGACY_KEYS) delete rest[k];
  rest.templates = [
    {
      ...DEFAULTS.templates[0],
      subject: old.subject ?? DEFAULT_SUBJECT,
      body: old.body ?? DEFAULT_BODY,
    },
  ];
  const forms: FormConfig[] = old.pollId
    ? [
        {
          ...newForm(old.pollId, old.pollTitle ?? "", old.questions ?? [], {
            emailVar: old.emailVar ?? "",
            firstNameVar: old.firstNameVar ?? "",
            lastNameVar: old.lastNameVar ?? "",
          }),
          enabled: old.enabled ?? false,
          sendExisting: old.sendExisting ?? false,
        },
      ]
    : [];
  return { ...rest, forms };
}

const KEY = "settings";

export class Settings {
  #store: Store;
  constructor(store: Store) {
    this.#store = store;
    const raw = store.getKv(KEY);
    const migrated = raw ? migrateLegacy(JSON.parse(raw)) : null;
    if (migrated) store.setKv(KEY, JSON.stringify(migrated));
  }

  get(): SettingsData {
    const raw = this.#store.getKv(KEY);
    return {
      ...DEFAULTS,
      ...(raw ? (JSON.parse(raw) as Partial<SettingsData>) : {}),
    };
  }

  update(patch: Partial<SettingsData>): SettingsData {
    const next = { ...this.get(), ...patch };
    this.#store.setKv(KEY, JSON.stringify(next));
    return next;
  }

  // ---- forms ----

  form(pollId: number): FormConfig | undefined {
    return this.get().forms.find((f) => f.pollId === pollId);
  }

  addForm(form: FormConfig): void {
    const { forms, nextFormGen: gen } = this.get();
    if (forms.some((f) => f.pollId === form.pollId))
      throw new Error(`form ${form.pollId} exists already`);
    this.update({ forms: [...forms, { ...form, gen }], nextFormGen: gen + 1 });
  }

  /** Changes a form; starting or pausing it (`enabled` changes) gives it a new generation. */
  updateForm(
    pollId: number,
    patch: Partial<Omit<FormConfig, "pollId" | "gen">>,
  ): void {
    const { forms, nextFormGen: gen } = this.get();
    const old = forms.find((f) => f.pollId === pollId);
    const newGen =
      old !== undefined &&
      patch.enabled !== undefined &&
      patch.enabled !== old.enabled;
    this.update({
      forms: forms.map((f) =>
        f.pollId === pollId
          ? { ...f, ...patch, ...(newGen ? { gen } : {}) }
          : f,
      ),
      ...(newGen ? { nextFormGen: gen + 1 } : {}),
    });
  }

  /** Changed meanwhile? False once the form was removed (maybe re-added), started or paused since `f` was read. */
  isCurrent(f: FormConfig): boolean {
    return this.form(f.pollId)?.gen === f.gen;
  }

  /** Removes a form and deletes its signups and state, so adding it again starts from scratch. */
  removeForm(pollId: number): void {
    // The form first, so a poll result still in flight is dropped (see isCurrent).
    this.update({
      forms: this.get().forms.filter((f) => f.pollId !== pollId),
    });
    this.#store.clearPollData(pollId);
  }

  // ---- mail templates ----

  /** Adds a template and returns its id. */
  addTemplate(name: string, subject: string, body: string): number {
    const s = this.get();
    const id = s.nextTemplateId;
    this.update({
      templates: [...s.templates, { id, name, subject, body }],
      nextTemplateId: id + 1,
    });
    return id;
  }

  updateTemplate(id: number, patch: Partial<Omit<MailTemplate, "id">>): void {
    this.update({
      templates: this.get().templates.map((t) =>
        t.id === id ? { ...t, ...patch } : t,
      ),
    });
  }

  setDefaultTemplate(id: number): void {
    if (!this.get().templates.some((t) => t.id === id))
      throw new Error(`template ${id} not found`);
    this.update({ defaultTemplateId: id });
  }

  /** Removes a template; forms that used it fall back to the default. The default cannot be removed. */
  removeTemplate(id: number): void {
    const s = this.get();
    if (id === s.defaultTemplateId)
      throw new Error("Der Standard-Text kann nicht gelöscht werden.");
    this.update({
      templates: s.templates.filter((t) => t.id !== id),
      forms: s.forms.map((f) =>
        f.templateId === id ? { ...f, templateId: null } : f,
      ),
    });
  }

  /** Forms that are started and fully configured: these are polled. */
  activeForms(): FormConfig[] {
    const s = this.get();
    if (this.missing(s).length) return [];
    return s.forms.filter((f) => f.enabled && this.formMissing(f).length === 0);
  }

  /**
   * Started forms, ready or not: their queued rows are mailed. A form that stops being ready keeps
   * sending what it already queued until the admin pauses it.
   */
  startedForms(s: SettingsData = this.get()): FormConfig[] {
    return s.forms.filter((f) => f.enabled);
  }

  // ---- readiness ----

  /** What still has to be configured globally before any form can start (German, shown in the UI). */
  missing(s: SettingsData = this.get()): string[] {
    const out: string[] = [];
    if (!s.apiKey) out.push("LamaPoll API-Schlüssel");
    if (s.forms.length === 0) out.push("Formular");
    if (!s.smtpHost) out.push("SMTP-Server");
    if (!s.fromEmail) out.push("Absender-Adresse");
    return out;
  }

  /** What one form still needs. */
  formMissing(f: FormConfig): string[] {
    return f.emailVar ? [] : ["E-Mail-Feld"];
  }

  /** Global settings and this form are complete, so the form can be started. */
  isReady(f: FormConfig, s: SettingsData = this.get()): boolean {
    return this.missing(s).length === 0 && this.formMissing(f).length === 0;
  }
}

const mask = (v: string): string =>
  v === "" ? "" : v.length > 4 ? `••••${v.slice(-4)}` : "••••";

/** For display only: secrets are never sent back to the browser. */
export function maskSecrets(s: SettingsData): SettingsData {
  return { ...s, apiKey: mask(s.apiKey), smtpPassword: mask(s.smtpPassword) };
}
