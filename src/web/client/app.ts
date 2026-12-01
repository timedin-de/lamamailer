// Browser code: small progressive enhancements, every page also works without JavaScript.
// Compiled by tsc (tsconfig.client.json) to dist/src/web/static/app.js, served as /static/app.js.

// <select data-autosubmit>: submit the form as soon as another option is picked.
for (const select of document.querySelectorAll<HTMLSelectElement>(
  "select[data-autosubmit]",
)) {
  select.addEventListener("change", () => select.form?.submit());
}
