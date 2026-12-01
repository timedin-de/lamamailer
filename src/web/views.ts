// Server-rendered HTML pages (German UI). The markup lives in ./templates/*.html (Handlebars); this file only
// prepares the data. {{value}} is HTML-escaped by Handlebars; {{{raw}}} is used only for the page body in layout.html.
import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import type {
  FormConfig,
  MailTemplate,
  SettingsData,
} from "../core/settings.ts";
import type { Signup } from "../core/store.ts";
import type { FieldChoice, LamaPoll } from "../core/types.ts";

const hbs = Handlebars.create();
const source = (name: string): string =>
  readFileSync(new URL(`./templates/${name}.html`, import.meta.url), "utf8");
hbs.registerPartial("messages", source("partials/messages"));
hbs.registerPartial("options", source("partials/options"));

const compile = (name: string) => hbs.compile(source(name));
const templates = {
  layout: compile("layout"),
  setup: compile("setup"),
  login: compile("login"),
  dashboard: compile("dashboard"),
  settings: compile("settings"),
  forms: compile("forms"),
  template: compile("template"),
  account: compile("account"),
};

type Nav = "dashboard" | "forms" | "template" | "settings" | "account" | "";
type Page = Exclude<keyof typeof templates, "layout">;

function render(
  page: Page,
  title: string,
  data: object,
  nav: Nav = "",
): string {
  return templates.layout({
    title,
    nav: nav ? { [nav]: true } : null,
    body: templates[page](data),
  });
}

interface Option {
  value: string;
  label: string;
  selected: boolean;
}
const opt = (value: string, label: string, selected: boolean): Option => ({
  value,
  label,
  selected,
});

// ---------- setup / login ----------

export const setupPage = (error?: string): string =>
  render("setup", "Einrichtung", { error });

export const loginPage = (error?: string): string =>
  render("login", "Anmelden", { error });

// ---------- dashboard ----------

export type DashState = "unconfigured" | "ready" | "active" | "paused";
interface LastPoll {
  at: number;
  ok: boolean;
  error?: string;
  added?: number;
  fetched?: number;
}
/** One form on the dashboard: its state, last poll and counts. */
export interface FormCard {
  pollId: number;
  title: string;
  state: DashState;
  ready: boolean; // global settings and this form are complete (polling needs it, "active" does not imply it)
  missing: string[]; // what this form still needs
  lastPoll: LastPoll | null;
  counts: Record<string, number>;
}
export interface DashboardView {
  missing: string[]; // global settings still missing
  forms: FormCard[];
  counts: Record<string, number>; // of the list below (all forms or the filtered one)
  rows: (Signup & { stale: boolean; formTitle: string })[];
  filter: string;
  form: number | null; // form filter
  page: number; // 1-based, already clamped to 1..pages
  pages: number;
  staleCount: number;
  error?: string;
}

/** Dashboard URL keeping the filters. */
function dashUrl(filter: string, form: number | null, page?: number): string {
  const q = new URLSearchParams();
  if (form !== null) q.set("form", String(form));
  if (filter) q.set("status", filter);
  if (page !== undefined) q.set("page", String(page));
  return `/?${q}`;
}

const fmt = (ms: number) => (ms ? new Date(ms).toLocaleString("de-DE") : "–");
const countList = (c: Record<string, number>) =>
  Object.entries(c).map(([status, n]) => ({ status, n }));

export function dashboardPage(v: DashboardView): string {
  return render(
    "dashboard",
    "Übersicht",
    {
      ...v,
      // Forms are added on their own page; the rest of `missing` is set on the settings page.
      needsForm: v.forms.length === 0,
      needsSettings: v.missing.length > (v.forms.length === 0 ? 1 : 0),
      forms: v.forms.map((f) => ({
        ...f,
        is: { [f.state]: true },
        lastPoll: f.lastPoll && {
          ...f.lastPoll,
          at: fmt(f.lastPoll.at),
          fetched: f.lastPoll.fetched ?? 0,
          added: f.lastPoll.added ?? 0,
        },
        counts: countList(f.counts),
        filtered: f.pollId === v.form,
        url: dashUrl("", f.pollId),
      })),
      formTitle: v.forms.find((f) => f.pollId === v.form)?.title,
      showAll: v.filter !== "" || v.form !== null,
      counts: countList(v.counts).map((c) => ({
        ...c,
        url: dashUrl(c.status, v.form),
      })),
      pager: v.pages > 1 && {
        page: v.page,
        pages: v.pages,
        prev: v.page > 1 && dashUrl(v.filter, v.form, v.page - 1),
        next: v.page < v.pages && dashUrl(v.filter, v.form, v.page + 1),
      },
      rows: v.rows.map((r) => ({
        ...r,
        createdAt: fmt(r.createdAt),
        canRetry: r.stale || r.status === "failed" || r.status === "skipped",
      })),
    },
    "dashboard",
  );
}

// ---------- settings ----------

export interface SettingsView {
  s: SettingsData; // secrets already masked
  notice?: string;
  error?: string;
}

const NOTICES: Record<string, string> = {
  key: "API-Schlüssel gespeichert.",
  formAdded: "Formular hinzugefügt. Starten Sie es auf der Übersicht.",
  formRemoved: "Formular entfernt.",
  fields: "Felder gespeichert.",
  formTemplate: "Mail-Text des Formulars gespeichert.",
  defaultTemplate: "Als Standard-Text festgelegt.",
  templateRemoved: "Mail-Text gelöscht.",
  refresh: "Fragen neu geladen.",
  advanced: "Erweiterte Einstellungen gespeichert.",
  smtp: "SMTP-Einstellungen gespeichert.",
  sending: "Versand-Regeln gespeichert.",
  saved: "Gespeichert.",
  password: "Passwort geändert.",
};
export const noticeFor = (key: unknown): string | undefined =>
  typeof key === "string" ? NOTICES[key] : undefined;

export function settingsPage(v: SettingsView): string {
  const { s } = v;
  return render(
    "settings",
    "Einstellungen",
    {
      s,
      notice: v.notice,
      error: v.error,
      dateFromOptions: [
        opt("date", "Nur Datum (Standard)", s.dateFromFormat === "date"),
        opt("datetime", "Datum und Uhrzeit", s.dateFromFormat === "datetime"),
      ],
      securityOptions: [
        opt("starttls", "STARTTLS (Port 587)", s.smtpSecurity === "starttls"),
        opt("tls", "TLS (Port 465)", s.smtpSecurity === "tls"),
        opt("none", "Keine (nur lokal)", s.smtpSecurity === "none"),
      ],
    },
    "settings",
  );
}

// ---------- forms ----------

export interface FormsView {
  hasKey: boolean;
  polls: LamaPoll[] | null; // null: no key or the list could not be loaded
  pollsError?: string;
  templates: MailTemplate[];
  defaultTemplateName: string;
  forms: { form: FormConfig; choices: FieldChoice[] }[];
  notice?: string;
  error?: string;
}

export function formsPage(v: FormsView): string {
  const added = new Set(v.forms.map(({ form }) => form.pollId));
  const notAdded = (v.polls ?? []).filter((p) => !added.has(p.id));
  return render(
    "forms",
    "Formulare",
    {
      hasKey: v.hasKey,
      notice: v.notice,
      error: v.error,
      pollsError: v.pollsError,
      pollsLoaded: v.polls !== null, // [] is a successful (empty) answer, not an error
      hasPolls: (v.polls ?? []).length > 0,
      addOptions: notAdded.length > 0 && [
        opt("", "— bitte wählen —", true),
        ...notAdded.map((p) =>
          opt(String(p.id), `${p.name} (#${p.id})`, false),
        ),
      ],
      forms: v.forms.map(({ form: f, choices }) => {
        const fieldOptions = (current: string, optional: boolean): Option[] => [
          ...(optional ? [opt("", "— keines —", current === "")] : []),
          ...choices.map((c) =>
            opt(c.varname, `${c.label} · ${c.varname}`, c.varname === current),
          ),
        ];
        return {
          pollId: f.pollId,
          title: f.title,
          emailOptions: fieldOptions(f.emailVar, false),
          firstNameOptions: fieldOptions(f.firstNameVar, true),
          lastNameOptions: fieldOptions(f.lastNameVar, true),
          choiceCount: choices.length,
          templateOptions: [
            opt(
              "",
              `Standard-Text (${v.defaultTemplateName})`,
              f.templateId === null,
            ),
            ...v.templates.map((t) =>
              opt(String(t.id), t.name, t.id === f.templateId),
            ),
          ],
        };
      }),
    },
    "forms",
  );
}

// ---------- mail templates ----------

/** What the editor shows: a saved template or unsaved input (id 0 = no template, e.g. a bad hidden field). */
export type TemplateEdit = MailTemplate;

export interface TemplateView {
  templates: MailTemplate[];
  defaultId: number;
  edit: TemplateEdit;
  usedBy: string[]; // titles of the forms that send the edited template
  notice?: string;
  error?: string;
  preview?: { subject: string; html: string; text: string; unknown: string[] };
}

const templateLabel = (t: MailTemplate, defaultId: number) =>
  t.id === defaultId ? `${t.name} (Standard)` : t.name;

export function templatePage(v: TemplateView): string {
  return render(
    "template",
    "Mail-Texte",
    {
      ...v,
      templateOptions: v.templates.map((t) =>
        opt(String(t.id), templateLabel(t, v.defaultId), t.id === v.edit.id),
      ),
      isDefault: v.edit.id === v.defaultId,
      saved: v.edit.id > 0,
      preview: v.preview && {
        ...v.preview,
        unknown: v.preview.unknown.map((u) => `{${u}}`),
      },
    },
    "template",
  );
}

// ---------- account ----------

export const accountPage = (notice?: string, error?: string): string =>
  render("account", "Konto", { notice, error }, "account");
