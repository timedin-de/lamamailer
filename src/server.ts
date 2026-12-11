// Entry point: opens the database, starts poller + sender + admin web server, shuts down cleanly.
// The only environment variables: HOST (default 127.0.0.1), PORT (default 3000), DATA_DIR (default ./data) and
// AUTH_HEADER (optional: login by an auth proxy that sends the user name in this header) with AUTH_LOGOUT_URL
// (optional: the proxy's sign-out URL for "Abmelden").
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Settings } from "./core/settings.ts";
import { Store } from "./core/store.ts";
import { Poller } from "./lamapoll/poller.ts";
import { createSmtpMailer } from "./mail/mailer.ts";
import { Notifier, type Notice } from "./mail/notifier.ts";
import { Sender } from "./mail/sender.ts";
import { createApp } from "./web/app.ts";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);
const dataDir = process.env.DATA_DIR ?? "./data";
const authHeader = process.env.AUTH_HEADER?.trim() || undefined;
const authLogoutUrl = process.env.AUTH_LOGOUT_URL?.trim() || undefined;

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const dbPath = join(dataDir, "mailer.db");
const store = new Store(dbPath);
chmodSync(dbPath, 0o600); // the file holds the API key and the SMTP password

const settings = new Settings(store);
const getMailer = () => createSmtpMailer(settings.get());
const notifier = new Notifier({ settings, getMailer });
const notify = (n: Notice) => void notifier.notify(n); // never throws
const poller = new Poller({ store, settings, notify });
const sender = new Sender({ store, settings, getMailer, notify });
const { app, setupToken } = createApp({
  store,
  settings,
  authHeader,
  authLogoutUrl,
});

const server = app.listen(port, host, () => {
  console.log(`Anmelde-Mailer läuft auf http://${host}:${port}`);
  if (authHeader) {
    console.log(
      `Anmeldung über den Anmelde-Proxy (Header ${authHeader}). Die App darf nur über den Proxy erreichbar sein!`,
    );
  } else if (store.getKv("admin_hash") === null) {
    console.log(
      `\n  Erster Start! Öffnen Sie die Adresse oben und legen Sie das Admin-Passwort fest.\n  Setup-Code: ${setupToken}\n`,
    );
  }
});

// Ctrl-C or `systemctl stop`: stop the loops, let a running send finish and record its result, then exit.
const stop = new AbortController();
const loops = Promise.all([poller.run(stop.signal), sender.run(stop.signal)]);

async function shutdown(): Promise<void> {
  console.log("Beende …");
  stop.abort();
  server.close();
  server.closeIdleConnections();
  await loops;
  store.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
