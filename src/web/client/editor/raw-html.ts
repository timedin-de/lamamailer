// HTML the visual editor cannot edit (styles, tables, images, ...) is kept unchanged as a locked block or inline
// element. Tables, images and the like are shown as they look (read-only); things without a look (CSS, scripts,
// embeds) as a label. It is saved back exactly as it was; editing it is possible under "HTML bearbeiten".
import { Node } from "@tiptap/core";
import DOMPurify from "dompurify";

/** Block elements kept as a whole, and the name shown for them. */
const BLOCKS: Record<string, string> = {
  style: "CSS-Stile",
  script: "Skript",
  table: "Tabelle",
  center: "Zentrierter Bereich",
  pre: "Vorformatierter Text",
  iframe: "Eingebetteter Inhalt",
  object: "Eingebetteter Inhalt",
  embed: "Eingebetteter Inhalt",
  video: "Video",
  audio: "Audio",
  svg: "Grafik",
  form: "Formular",
};
/** Inline elements kept as a whole. */
const INLINE: Record<string, string> = { img: "Bild" };

/** Shown as they look; everything else as its label. */
const RENDERED = new Set(["table", "center", "pre", "svg", "img"]);

/** CSS selector for every element that is kept as raw HTML. */
export const RAW_SELECTOR = [
  ...Object.keys(BLOCKS),
  ...Object.keys(INLINE),
].join(",");

const tagOf = (html: string) =>
  /^<([a-z0-9]+)/i.exec(html)?.[1]?.toLowerCase() ?? "";

/**
 * For showing in the admin page (a vetted sanitizer: no scripts, embeds, event handlers or unsafe URLs). <style>
 * is dropped too: shown here it would restyle the whole admin page (scoped-css.ts applies mail CSS safely).
 * null if DOMPurify cannot parse it.
 */
function safeFragment(html: string): DocumentFragment | null {
  return DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ["style", "form"],
  });
}

const rawNode = (
  name: string,
  inline: boolean,
  names: Record<string, string>,
) =>
  Node.create({
    name,
    group: inline ? "inline" : "block",
    inline,
    atom: true,
    selectable: true,
    draggable: true,
    addAttributes() {
      return {
        html: {
          default: "",
          // own markup (data-raw) or one of the elements above
          parseHTML: (el) => el.getAttribute("data-raw") ?? el.outerHTML,
          renderHTML: (attrs) => ({ "data-raw": attrs.html }),
        },
      };
    },
    parseHTML() {
      return [
        { tag: `${inline ? "span" : "div"}[data-raw]`, priority: 60 },
        ...Object.keys(names).map((tag) => ({ tag, priority: 60 })),
      ];
    },
    // What getHTML() returns (and toMailHtml turns back into the original).
    renderHTML({ HTMLAttributes }) {
      return [inline ? "span" : "div", HTMLAttributes];
    },
    // What the editor shows.
    addNodeView() {
      return ({ node }) => {
        const html = String(node.attrs.html);
        const tag = tagOf(html);
        const dom = document.createElement(inline ? "span" : "div");
        dom.contentEditable = "false";
        dom.title =
          "Wird unverändert übernommen. Bearbeiten unter „HTML bearbeiten“.";
        // not parsable: shown as its label, like the elements without a look
        const view = RENDERED.has(tag) ? safeFragment(html) : null;
        if (view) {
          dom.className = inline ? "raw-view raw-inline" : "raw-view raw-block";
          dom.append(view);
        } else {
          dom.className = inline ? "raw raw-inline" : "raw raw-block";
          dom.textContent = names[tag] ?? "HTML";
        }
        return { dom };
      };
    },
  });

export const rawBlock = rawNode("rawBlock", false, BLOCKS);
export const rawInline = rawNode("rawInline", true, INLINE);
