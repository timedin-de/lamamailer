// The usual SMTP port per encryption.
const PORTS: Record<string, string> = {
  starttls: "587",
  tls: "465",
  none: "25",
};

/**
 * <select data-port-for="portInputId">: picking the SMTP encryption sets the usual port, unless the admin typed
 * a custom one.
 */
export function setupSmtpPort(): void {
  for (const select of document.querySelectorAll<HTMLSelectElement>(
    "select[data-port-for]",
  )) {
    const port = document.getElementById(select.dataset.portFor ?? "");
    if (!(port instanceof HTMLInputElement)) continue;
    select.addEventListener("change", () => {
      if (Object.values(PORTS).includes(port.value))
        port.value = PORTS[select.value] ?? port.value;
    });
  }
}
