// Placeholders like {first_name} in the mail editor: shown as a chip with a plain name ("Vorname"), saved as
// the {code} the server fills in.
import { Node, mergeAttributes } from "@tiptap/core";

/** Same syntax as the server (src/mail/template.ts). */
const PLACEHOLDER = /\{[a-z_]+(?::[\w.]+)?\}/g;

/** Plain name of a placeholder; `labels` comes from the insert buttons on the page. */
export function labelOf(code: string, labels: Map<string, string>): string {
  const field = /^\{field:(.+)\}$/.exec(code);
  return labels.get(code) ?? (field ? `Antwort ${field[1]}` : code);
}

/** The TipTap node: an inline, non-editable chip that stands for one placeholder. */
export const placeholderNode = (labels: Map<string, string>) =>
  Node.create({
    name: "placeholder",
    group: "inline",
    inline: true,
    atom: true,
    selectable: true,
    addAttributes() {
      return {
        code: {
          default: "",
          parseHTML: (el) => el.getAttribute("data-ph") ?? "",
          renderHTML: (attrs) => ({ "data-ph": attrs.code }),
        },
      };
    },
    parseHTML() {
      return [{ tag: "span[data-ph]" }];
    },
    renderHTML({ node, HTMLAttributes }) {
      return [
        "span",
        mergeAttributes(HTMLAttributes, {
          class: "ph",
          title: node.attrs.code,
        }),
        labelOf(node.attrs.code, labels),
      ];
    },
    renderText({ node }) {
      return node.attrs.code;
    },
  });

/** Mail HTML -> editor HTML: {codes} in the text become chip markup (attributes such as href stay as they are). */
export function toEditorHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  for (const text of texts) {
    const value = text.nodeValue ?? "";
    const matches = [...value.matchAll(PLACEHOLDER)];
    if (matches.length === 0) continue;
    const parts: (string | HTMLElement)[] = [];
    let last = 0;
    for (const m of matches) {
      const span = doc.createElement("span");
      span.dataset.ph = m[0];
      parts.push(value.slice(last, m.index), span);
      last = m.index + m[0].length;
    }
    parts.push(value.slice(last));
    text.replaceWith(...parts);
  }
  return doc.body.innerHTML;
}

/** Editor HTML -> mail HTML: chips become {codes} again. */
export function toMailHtml(html: string): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  for (const el of doc.body.querySelectorAll<HTMLElement>("span[data-ph]"))
    el.replaceWith(el.dataset.ph ?? "");
  return doc.body.innerHTML;
}
