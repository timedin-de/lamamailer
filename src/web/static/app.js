// Small progressive enhancements; every page also works without JavaScript. Runs in the browser.
/* global document */

// <select data-autosubmit>: submit the form as soon as another option is picked.
for (const select of document.querySelectorAll("select[data-autosubmit]")) {
  select.addEventListener("change", () => select.form.submit());
}
