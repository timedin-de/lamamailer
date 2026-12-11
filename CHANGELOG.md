# Changelog

All notable changes to lamamailer are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.6.0] - 2026-12-11

### Added

- _Einstellungen → Versand-Regeln_: optional _Fehler melden an_ address. It gets a mail when a confirmation mail
  failed its second try (or its only one) and when a form's LamaPoll request failed twice in a row, at most once
  an hour for mails and per form. The notice goes over the same SMTP server, so it cannot report that server being
  down.

## [1.5.0] - 2026-12-04

### Added

- With SSO, `AUTH_LOGOUT_URL` (e.g. `/oauth2/sign_out`) shows an _Abmelden_ link in the menu. The `deploy/sso/`
  example sets it.

### Fixed

- _Formulare_: a saved e-mail or name field that is no longer in the poll no longer silently turns into the first
  question on the next save. The picker shows "bitte neu wählen" (e-mail) or "nicht verwenden" (names) with the old
  field, also after _Fragen aus LamaPoll neu laden_ removed it, until the fields are saved.
- `AUTH_HEADER` accepts every valid header name, e.g. with `_`.
- `deploy/sso/`: after login, users land on the full address they opened (the query is no longer cut at `&`, and
  an `rd` in it no longer wins). The example requests the `groups` scope, so providers that only send groups on
  request no longer refuse everyone. The proxy cookie is `SameSite=Lax`.

## [1.4.0] - 2026-12-03

### Added

- Login via SSO: with `AUTH_HEADER` set (e.g. `X-Forwarded-Email`), an auth proxy such as oauth2-proxy logs users in
  instead of the admin password. The user name is shown in the menu; setup code, password, _Konto_ and logout are
  gone in this mode. `deploy/sso/` has a Docker Compose example (Caddy, oauth2-proxy, lamamailer) where only
  members of one OpenID Connect group may open the app.

## [1.3.0] - 2026-12-03

### Changed

- The e-mail and name pickers on _Formulare_ group the questions by poll page ("Seite 1", "Seite 2", ...) in page
  order. The same question text on different pages no longer needs the variable name to tell them apart.

## [1.2.0] - 2026-12-01

### Added

- One API key can now watch several forms (polls). Each form has its own e-mail and name fields and is started and
  paused on its own; the "mail existing signups?" question is asked per form. A form whose polls fail backs off on its
  own without slowing the others.
- Mail texts are now named templates (_Mail-Texte_): create, edit, delete and pick a default. Each form sends the
  default template unless another one is chosen for it, and several forms can share one. The page has a template
  selector and shows which forms use the template.
- New page _Formulare_ to add and remove forms and pick their fields and template. _Einstellungen_ now only holds the
  global settings (API key, technical options, SMTP, sending rules).
- The dashboard shows a card per form (state, last poll, counts); the signup list has a form column and a form filter.
- The admin UI is made for non-technical users: statuses and reasons in plain German ("Fehlgeschlagen: Die
  E-Mail-Adresse ist ungültig") with technical details folded away, relative times, one clear action per form card,
  "Ist angekommen" / "Nochmal senden" for mails with an unclear status, and questions by their text instead of
  variable names. A form's fields and mail text are saved with one button.
- Mail texts are edited in a visual editor (bold, headings, lists, links) with buttons that insert personal details
  as named chips ("Vorname", "Alle Antworten"); pasted text arrives without formatting. "HTML bearbeiten" stays
  available for advanced users. Styled HTML keeps working in the editor: inline and block styles (`style`, `class`,
  `<div>` boxes, `<font>`) stay editable and visible, `<style>` rules apply in the editor, and what it cannot edit
  (tables, images, CSS, scripts) is kept unchanged as a locked block that shows how it looks. "HTML bearbeiten"
  shows the HTML indented and one block per line; "Formatieren" tidies up hand-typed HTML.
- The settings page starts with an overview of what is set up, explains every field and fills in the usual SMTP
  port for the chosen encryption.

### Fixed

- A form without a chosen e-mail question showed the first question as if it were chosen.

### Changed

- Instead of switching the poll, remove a form and add another. Removing a form deletes only that form's signups.
- Existing installations are migrated on the first start: the configured poll becomes the first form with its
  signups, fields and state, and its mail text becomes the default template, so mails stay the same.
- The sources are now compiled with `tsc` (`npm run build`) instead of run directly. **Upgrade note:** run
  `npm ci && npm run build`; the entry point is `dist/src/server.js` (update custom systemd units, see
  `deploy/lamamailer.service`). The Docker image builds itself.
- Every mail now gets the same frame (width, font, colours), added when sending. Mail texts only hold the content;
  existing texts that bring their own frame keep working.

## [1.1.0] - 2026-11-07

### Added

- The signup list on the dashboard is paginated (50 per page, "« Neuere" / "Ältere »"), so every signup can be
  reached instead of only the newest 200. The status filter is kept while paging, and the warning about rows stuck in
  "sending" now counts the whole queue, not just the rows shown.

### Fixed

- A failed mail (e.g. an SMTP rate limit) now pauses the whole queue instead of moving on to the next signup, so the
  limit can recover. The pause starts at 30 seconds, doubles with every further failure in a row (up to 30 minutes)
  and ends with the first successful mail.

## [1.0.0] - 2026-10-30

First release.
