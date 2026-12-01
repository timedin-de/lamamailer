// Placeholders like {first_name} in the mail editor: shown as a chip with a plain name ("Vorname"), saved as
// the {code} the server fills in.
import { Node, mergeAttributes } from "@tiptap/core";

/** Same syntax as the server (src/mail/template.ts). */
export const PLACEHOLDER = /\{[a-z_]+(?::[\w.]+)?\}/g;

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
