/** <select data-autosubmit>: submits its form as soon as another option is picked (e.g. the template picker). */
export function setupAutosubmit(): void {
  for (const select of document.querySelectorAll<HTMLSelectElement>(
    "select[data-autosubmit]",
  )) {
    select.addEventListener("change", () => select.form?.submit());
  }
}
