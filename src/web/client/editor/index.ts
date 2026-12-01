// The visual mail editor (TipTap) on the "Mail-Texte" page. It replaces the HTML textarea, which stays the form
// field: the server always receives plain HTML with {placeholders}. The mail layout (width, font) is added by
// the server, so the editor only holds the content.
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { placeholderNode, toEditorHtml, toMailHtml } from "./placeholder.ts";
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
        heading: { levels: [1, 2, 3] },
        code: false,
        codeBlock: false,
        blockquote: false,
        horizontalRule: false,
        strike: false,
        link: { openOnClick: false, autolink: true },
      }),
      placeholderNode(labels),
    ],
    content: toEditorHtml(textarea.value),
    editorProps: {
      attributes: { "aria-label": "Text der Mail" },
      // Paste as plain text: no formatting junk from Word or web pages.
      transformPastedHTML: () => "",
    },
  });

  // "HTML bearbeiten" for advanced users: the textarea itself. Text the editor cannot keep (styles, tables, ...)
  // is only editable there, so nothing gets lost.
  const htmlOnly = /<(style|script|table|iframe|object|embed|form)\b/i.test(
    textarea.value,
  );
  let htmlMode = false;
  const toggle = document.createElement("button");
  toggle.type = "button";
  const toolbar = createToolbar(editor, [toggle]);
  mount.before(toolbar.element);

  function setHtmlMode(on: boolean): void {
    if (on) textarea!.value = toMailHtml(editor.getHTML());
    else editor.commands.setContent(toEditorHtml(textarea!.value));
    htmlMode = on;
    textarea!.hidden = !on;
    mount.hidden = on;
    toolbar.setEnabled(!on);
    toggle.textContent = on ? "Zurück zur normalen Ansicht" : "HTML bearbeiten";
    toggle.title = on ? "" : "Für Fortgeschrittene";
  }
  toggle.addEventListener("click", () => setHtmlMode(!htmlMode));
  setHtmlMode(htmlOnly);
  if (htmlOnly) {
    toggle.disabled = true;
    toggle.title =
      "Dieser Text enthält HTML (z. B. Tabellen oder Styles), das nur hier bearbeitet werden kann.";
  }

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
