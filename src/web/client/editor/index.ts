// The visual mail editor (TipTap) on the "Mail-Texte" page. It replaces the HTML textarea, which stays the form
// field: the server always receives plain HTML with {placeholders}. The mail layout (width, font) is added by
// the server. Inline and block styles stay editable (styles.ts); HTML it cannot edit (CSS, tables, images) is
// kept as locked blocks that show how they look (raw-html.ts), and <style> rules apply inside it (scoped-css.ts).
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { toEditorHtml, toMailHtml } from "./convert.ts";
import { formatHtml } from "./format-html.ts";
import { placeholderNode } from "./placeholder.ts";
import { rawBlock, rawInline } from "./raw-html.ts";
import { applyMailCss } from "./scoped-css.ts";
import { blockStyles, keptInline, styledBox, styledSpan } from "./styles.ts";
import { createToolbar } from "./toolbar.ts";

export function setupMailEditor(): void {
  const textarea = document.querySelector<HTMLTextAreaElement>(
    "textarea[data-editor]",
  );
  if (!textarea) return;
  const subject = document.querySelector<HTMLInputElement>(
    "[data-placeholder-target]",
  );
  const insertButtons = [
    ...document.querySelectorAll<HTMLButtonElement>("button[data-placeholder]"),
  ];
  const labels = new Map(
    insertButtons.map((b) => [
      b.dataset.placeholder ?? "",
      b.textContent?.trim() ?? "",
    ]),
  );

  const mount = document.createElement("div");
  mount.className = "editor";
  textarea.before(mount);

  const editor = new Editor({
    element: mount,
    extensions: [
      StarterKit.configure({
        // all levels, so <h4>-<h6> written under "HTML bearbeiten" are not saved as paragraphs
        heading: { levels: [1, 2, 3, 4, 5, 6] },
        code: false,
        codeBlock: false,
        strike: false,
        // keep links as written: no target/rel added
        link: {
          openOnClick: false,
          autolink: true,
          HTMLAttributes: { target: null, rel: null },
        },
      }),
      placeholderNode(labels),
      rawBlock,
      rawInline,
      blockStyles,
      styledSpan,
      keptInline,
      styledBox,
    ],
    content: toEditorHtml(textarea.value),
    editorProps: {
      attributes: { "aria-label": "Text der Mail" },
      // Paste as plain text: no formatting junk from Word or web pages.
      transformPastedHTML: () => "",
    },
  });
  applyMailCss(editor, mount);

  // "HTML bearbeiten" for advanced users: the textarea itself, e.g. to change a locked block. It opens formatted;
  // "Formatieren" tidies up hand-typed HTML.
  let htmlMode = false;
  const toggle = document.createElement("button");
  toggle.type = "button";
  const format = document.createElement("button");
  format.type = "button";
  format.textContent = "Formatieren";
  format.title = "HTML einrücken und übersichtlich umbrechen";
  format.addEventListener("click", () => {
    textarea.value = formatHtml(textarea.value);
    textarea.focus();
  });
  const toolbar = createToolbar(editor, [toggle, format]);
  mount.before(toolbar.element);

  function setHtmlMode(on: boolean): void {
    if (on) textarea!.value = formatHtml(toMailHtml(editor.getHTML()));
    else editor.commands.setContent(toEditorHtml(textarea!.value));
    htmlMode = on;
    textarea!.hidden = !on;
    mount.hidden = on;
    format.hidden = !on;
    toolbar.setEnabled(!on);
    toggle.textContent = on ? "Zurück zur normalen Ansicht" : "HTML bearbeiten";
    toggle.title = on ? "" : "Für Fortgeschrittene";
  }
  toggle.addEventListener("click", () => setHtmlMode(!htmlMode));
  setHtmlMode(false);

  textarea.form?.addEventListener("submit", () => {
    if (!htmlMode) textarea.value = toMailHtml(editor.getHTML());
  });

  // Insert buttons go into the field used last: the subject (as {code}) or the text (as chip).
  let target: "subject" | "body" = "body";
  subject?.addEventListener("focus", () => (target = "subject"));
  editor.on("focus", () => (target = "body"));
  textarea.addEventListener("focus", () => (target = "body"));

  for (const button of insertButtons) {
    button.addEventListener("mousedown", (e) => e.preventDefault()); // keep the cursor where it is
    button.addEventListener("click", () => {
      const code = button.dataset.placeholder ?? "";
      if (target === "subject" && subject) insertAtCursor(subject, code);
      else if (htmlMode) insertAtCursor(textarea, code);
      else
        editor
          .chain()
          .focus()
          .insertContent([
            { type: "placeholder", attrs: { code } },
            { type: "text", text: " " },
          ])
          .run();
    });
  }
}

function insertAtCursor(
  field: HTMLInputElement | HTMLTextAreaElement,
  text: string,
): void {
  const start = field.selectionStart ?? field.value.length;
  const end = field.selectionEnd ?? start;
  field.setRangeText(text, start, end, "end");
  field.focus();
}
