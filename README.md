# lamamailer (Node.js / TypeScript)

Sends an automatic confirmation e-mail for every new LamaPoll signup. LamaPoll has no webhooks, so the
service polls the `legacyResults` export, queues new submissions in SQLite and sends them over your SMTP server.

**Everything is configured in the admin UI.** The only thing you type is the LamaPoll API key; then you add one or
more polls (forms) from a list and pick each form's e-mail field (and optional first/last name) from its questions.
Every form sends a mail template of your choice (or the default one) and is started and paused on its own. SMTP, sending rules and queue management are in
the UI too.

One submission = one mail. The same address signing up twice gets two mails (capped by "Mails pro Adresse und Stunde").

> **Disclaimer:** This is an independent, unofficial project. It is not affiliated with, endorsed, sponsored or
> supported by LamaPoll or its operator. "LamaPoll" is used only to describe what this tool works with; the name and
> trademark belong to their respective owner. The software is provided as is, without warranty. You are responsible
> for using the LamaPoll API within its terms and for sending mail in line with applicable law (e.g. GDPR).

## Run it

Requires Node.js 24+. The TypeScript sources are compiled with `tsc` to `dist/`.

```sh
npm ci && npm run build
HOST=127.0.0.1 PORT=3000 DATA_DIR=./data npm start
```

On the first start the log prints a **Setup-Code**. Open the address, enter the code and choose the admin password.
Then follow the pages: _Einstellungen_ (1 LamaPoll API key, 2 SMTP, 3 sending rules), _Formulare_ (add forms, pick
fields and mail template), _Mail-Texte_, then _Übersicht → Starten_ for each form.

Updating from 1.1: the configured poll becomes the first form with its signups, fields and state; its mail text becomes
the default template.

The only environment variables are `HOST` (default `127.0.0.1`), `PORT` (default `3000`), `DATA_DIR` (default `./data`)
and the optional `AUTH_HEADER` and `AUTH_LOGOUT_URL` (see [Login via SSO](#login-via-sso-auth-proxy)).
The SQLite file in `DATA_DIR` holds the API key and SMTP password (file mode 600, directory mode 700): back it up nightly, keep it private.

## Production (Linux VPS)

```sh
sudo useradd --system --home /var/lib/lamamailer lamamailer
npm ci && npm run build   # in your checkout
sudo mkdir -p /opt/lamamailer && sudo cp -r dist package.json package-lock.json /opt/lamamailer/
cd /opt/lamamailer && sudo npm ci --omit=dev
sudo cp deploy/lamamailer.service /etc/systemd/system/ && sudo systemctl enable --now lamamailer
journalctl -u lamamailer | grep Setup-Code
```

### Docker (alternative)

```sh
docker build -t lamamailer .
docker run -d --name lamamailer --restart unless-stopped \
  -p 127.0.0.1:3000:3000 -v lamamailer-data:/data lamamailer
docker logs lamamailer | grep Setup-Code
```

Inside the container `HOST=0.0.0.0` and `DATA_DIR=/data`. Publish the port only on `127.0.0.1` and keep the proxy in
front. The volume holds the secrets, so back it up.

Put Caddy in front for HTTPS (`deploy/Caddyfile`) and allow only ports 22, 80 and 443. Behind a proxy the session cookie
automatically gets the `Secure` flag (via `X-Forwarded-Proto`). Set SPF, DKIM and DMARC for the sender domain: that matters
more for deliverability than anything in this code.

### Login via SSO (auth proxy)

lamamailer has a single shared admin password. To log in with personal accounts instead (any OpenID Connect
provider), put an auth proxy such as [oauth2-proxy](https://oauth2-proxy.github.io/oauth2-proxy/) in front and set
`AUTH_HEADER` to the header that carries the user name, e.g. `AUTH_HEADER=X-Forwarded-Email`. Then there is no setup
code, password or _Konto_ page in the app; the user name is shown in the menu. A request without the header
gets "Kein Zugriff". Set `AUTH_LOGOUT_URL` to the proxy's sign-out URL (oauth2-proxy: `/oauth2/sign_out`) to get an
_Abmelden_ link in the menu.

**Who may log in is decided by the proxy, not by lamamailer**: everyone who gets through is an admin (all forms and
settings are shared). For example:

1. Register a confidential OpenID Connect client `lamamailer` at your identity provider with the redirect URI
   `https://mailer.example.org/oauth2/callback`.
2. Put the people who should use the app into a group (e.g. `lamamailer-admins`) and have the provider include the
   user's groups in the ID token (claim `groups` by default). The example requests the `groups` scope, which most
   providers need for that (`OIDC_SCOPE` in `.env` changes it).
3. Use the ready-made example in [`deploy/sso/`](deploy/sso/): Caddy for HTTPS, oauth2-proxy that only lets members
   of `OIDC_ALLOWED_GROUP` through and lamamailer with `AUTH_HEADER=X-Forwarded-Email`, which publishes no port.

   ```sh
   cd deploy/sso
   cp .env.example .env   # hostname, issuer URL, client secret, allowed group, cookie secret
   docker compose up -d --build
   ```

   Caddy asks oauth2-proxy about every request (`forward_auth`) and copies the user's e-mail into `X-Forwarded-Email`.
   That also overwrites a header the browser sent itself. Not logged in: redirect to the provider's login. Logged in
   but not in the group: 403 from the proxy. _Abmelden_ in the menu leads to `/oauth2/sign_out`. The proxy's cookie
   is `SameSite=Lax`, which backs up the app's same-site check.

**Important:** the app trusts the header blindly. It must be reachable only through the proxy: keep `HOST=127.0.0.1`
(or publish the Docker port only on `127.0.0.1`), and make the proxy always set or remove the header.

## Mail templates

Mail texts are kept as named templates under _Mail-Texte_. One is the default; every form sends the default unless you
pick another template for it under _Formulare_, and several forms can share one template. Changing the default
template changes every form that has no own choice.

Texts are written in a visual editor (TipTap): bold, headings, lists, links, and buttons that insert personal details
as named chips. Every mail gets the same frame (width, font), so a text only holds its content. Under the hood a
template is HTML with placeholders: `{name}` `{first_name}` `{last_name}` `{email}` `{site_url}` `{answers}` (table of
all answers, decoded to readable labels) and `{field:V60}` (one answer by variable name); "HTML bearbeiten" shows it.
The page has a preview (sandboxed), a warning for unknown placeholders (e.g. a typo like `{frist_name}`), and
"Test-Mail senden".

Everything except _Einstellungen_ is written for non-technical users; the settings page is for the admin.

## How it behaves

- **First start:** signups that already exist when you click _Starten_ for a form are not mailed (your choice in the UI).
- **Polling:** every started form every 20 s (configurable) with a date-only `dateFrom` one day back (switchable to date
  and time); known submissions are ignored by their `vID` (per form). A form whose polls fail backs off up to 5 minutes
  without slowing the others; the error shows up on its dashboard card.
- **Removing a form** deletes its signups; adding it again starts from scratch.
- **Restart safe:** a row is marked `sending` before the SMTP call. If the server dies mid-send, that row is _not_
  resent automatically; the dashboard flags it and you choose "Bestätigen" (it was delivered) or "Erneut".
- **Security:** setup code on first start, scrypt password hashes, `HttpOnly` + `SameSite=Strict` session cookie,
  cross-site POSTs refused, HTML-escaped output, sandboxed template preview.

## Development

```sh
npm run build       # tsc -> dist/ (server + browser script), copies templates/CSS
npm test            # builds, then runs node:test on dist/test; no network needed
npm run typecheck   # tsc --noEmit for server and browser code
```

See `AGENTS.md` for the workflow rules.
