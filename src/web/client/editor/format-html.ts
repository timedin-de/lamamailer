// Formats mail HTML for "HTML bearbeiten" (js-beautify): block elements on their own lines, indented by nesting.
// Inline content and the content of <style>/<script>/<pre> stay as written, so the mail looks the same.
import { html as beautifyHtml } from "js-beautify";

export function formatHtml(html: string): string {
  return beautifyHtml(html, {
    indent_size: 2,
    wrap_line_length: 0, // never break long text lines
    preserve_newlines: false,
    extra_liners: [],
    unformatted: ["style", "script", "pre", "textarea"],
    templating: ["none"], // {first_name} etc. are plain text, not a template language
  });
}
