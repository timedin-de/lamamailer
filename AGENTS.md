# AGENTS.md

Guidance for AI coding agents (and humans) working in this repo.

## What this is

`lamamailer` (Node.js + TypeScript) sends a confirmation e-mail for every new LamaPoll signup. One API key can watch
several forms (polls): it polls `GET /polls/{id}/legacyResults` per form, queues submissions in SQLite and sends over
SMTP. All configuration happens in the admin UI: global settings (API key, technical options, SMTP, rules) on
"Einstellungen", forms (poll, e-mail field, which mail template) on "Formulare", mail templates on "Mail-Texte". Env vars are only
HOST, PORT, DATA_DIR and the optional AUTH_HEADER (login by an auth proxy instead of the admin password) with
AUTH_LOGOUT_URL (the proxy's sign-out link).

## Workflow rules (mandatory)

1. **TypeScript only**, server and browser code alike (no hand-written `.js`). `npm run build` -> `dist/`: `tsc`
   compiles server/tests/scripts (`tsconfig.json`; relative imports keep their `.ts` extension, rewritten on emit),
   esbuild bundles the browser code from `src/web/client/main.ts` to `/static/app.js` (`tsconfig.client.json` only
   type-checks it, DOM types). Non-TS files under `src/` are copied by `scripts/copy-assets.ts`. `npm test` builds
   into `build-test/`, so it never touches the `dist/` a dev server runs from. `npm run typecheck` must be clean.
2. **Red tests first.** Write the failing test, see it fail for the right reason, then implement.
3. **Few, meaningful commits** (per module/feature), Conventional Commits (`feat(scope): ...`), with the harness
   `Co-Authored-By` trailer. Run `npm run typecheck && npm test` before committing.
4. Never commit secrets or the `data/` directory.
5. User-visible changes get a `CHANGELOG.md` entry and a version bump, in the same commit. Bump with
   `npm version <patch|minor|major> --no-git-tag-version` (SemVer: fix = patch, new feature = minor, breaking =
   major), then move the entries from `## [Unreleased]` into a new `## [x.y.z] - YYYY-MM-DD` section and leave
   `## [Unreleased]` empty above it.

## Commands

```sh
npm run build | npm run dev (build + watch + restart) | npm test (builds into build-test/, runs its tests)
npm run typecheck | npm start (runs dist/src/server.js)
```

## Layout

```
src/server.ts              entry: wiring, loops, graceful shutdown, prints the setup code
src/core/store.ts          node:sqlite: queue, key/value, sessions (all state lives here)
src/core/migrate.ts        upgrades older databases (1.1 -> 1.2) before the store creates its schema
src/core/settings.ts       all settings (incl. forms[]) as one JSON document; readiness checks; secret masking
src/core/types.ts, util.ts shared types and helpers
src/lamapoll/client.ts     API client (polls, questions, legacyResults)  | csv.ts hand-written CSV parser
src/lamapoll/questions.ts  decode answers via question definitions; field pickers
src/lamapoll/poller.ts     per started form: fetch -> decode -> queue; backoff per form
src/mail/sender.ts         queue -> render (the row's form text) -> SMTP, retry/backoff | mailer.ts nodemailer wrapper
src/mail/template.ts       placeholder engine + answers table | default-body.html default mail text
src/mail/notifier.ts       admin notices on repeated failures (adminEmail), at most hourly per key, never throws
src/web/app.ts             Express admin app: setup/login, dashboard, forms, mail templates, settings, account
src/web/views.ts           prepares page data and renders src/web/templates/*.html (Handlebars, German UI)
src/web/templates/         layout.html, one file per page, partials/ | static/style.css served at /static
src/web/client/            browser TypeScript, one file per feature; main.ts is the entry -> /static/app.js
scripts/                   build helpers (copy-assets.ts)
src/web/auth.ts            scrypt password hashes, tokens
test/                      node:test; fakes via small interfaces (ResultsSource, Mailer, ApiClient), injectable clocks
```

## Design invariants (do not break)

- **One submission = one mail.** Dedup key is `(poll_id, "id:<vID>")` (`vID`s are only unique per poll), never the
  e-mail address.
- **All state in SQLite**; restart must be safe. Rows go `pending -> sending -> sent`; `sending` is written BEFORE the
  SMTP call. Stale `sending` rows are never resent automatically (admin decides).
- **Everything poll-related is per form**: watermark, first-run flag, last poll and "activated" are kv entries keyed
  `name:<pollId>` (`formKey`); start/pause (`enabled`), `sendExisting`, fields and `templateId` live in the form.
- **Mail templates are their own entity** (`settings.templates`, ids never reused). A form's `templateId: null` means
  "whatever the default is" (`mailTemplateOf`), so changing the default changes those forms. The default template
  cannot be removed; removing another one sets its forms back to `null`.
- New rows and the form's watermark are written in ONE transaction. A form's first poll after its start marks existing
  rows `skipped` unless the admin chose "auch vorhandene mailen".
- **Removing a form deletes everything of that form** (`Store.clearPollData(pollId)`), so adding it again asks the
  "existing signups" question again. Other forms are untouched. A poll result that arrives after the form was removed,
  paused or re-added is dropped: each form has a `gen` that changes on add/start/pause, and the poller only stores a
  result if `gen` is still the one it started with.
- Forms are polled independently (at most one request per form, a few at once); a slow form never delays the others.
- SQL placeholders are plain `?` only: Node 24.0 does not bind positional arguments to numbered ones (`?1`). There is no "switch poll" any more: remove one form, add another.
- The per-address cap counts mails over all forms. The sender only claims rows of started forms.
- `dateFrom` is date-only by default; overlap is one day, dedup by `vID` makes it harmless.
- With `AUTH_HEADER` set, the header's user is logged in: no setup, password, sessions, `/account` or `/logout`
  (only a link to `AUTH_LOGOUT_URL`, if set), and a request without it gets 401 (fail closed). Who may enter is the proxy's job; there are no roles in the app.
- Secrets (API key, SMTP password) are never rendered back into HTML; empty password field = keep the saved one.
- Template values are HTML-escaped; the subject is forced to one line (no header injection).
- Admin UI templates output values with `{{x}}` (escaped). Triple braces `{{{x}}}` only for the page body in
  `layout.html`; never for user or API data.
- Run in production with `node` directly (not `npm start`) so SIGTERM reaches the app.

## Gotchas

- The real `legacyResults` response is `{ numCols, numLines, data }` - there is NO `success` flag (the spec example
  even has a typo "sucess"). Only check that `data` is a string.
- Polls: always use `name`, never `title` (the public title). `LamaPoll` has no `title` field on purpose.
