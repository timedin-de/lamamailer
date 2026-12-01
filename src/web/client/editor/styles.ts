// Keeps inline and block styles of a mail text editable instead of dropping them:
//   block:  style/class on paragraphs, headings, lists, quotes; <div style="..."> as a box with editable content
//   inline: <span style="..."> and <font color="..."> as a mark that keeps its style; <s>, <sub>, <code>, ...
//           as a mark that keeps its tag
import { Extension, Mark, Node } from "@tiptap/core";

const keep = (name: "style" | "class") => ({
  default: null,
  parseHTML: (el: HTMLElement) => el.getAttribute(name),
  renderHTML: (attrs: Record<string, unknown>) =>
    attrs[name] ? { [name]: attrs[name] } : {},
});
const STYLE_ATTRS = { style: keep("style"), class: keep("class") };

/** Our own chips (placeholders, raw HTML) are spans too: they are not styled text. */
const isOwnSpan = (el: HTMLElement) =>
  el.hasAttribute("data-ph") || el.hasAttribute("data-raw");

/** style and class on the editable block nodes of StarterKit (and the link's style). */
export const blockStyles = Extension.create({
  name: "blockStyles",
  addGlobalAttributes() {
    return [
      {
        types: [
          "paragraph",
          "heading",
          "blockquote",
          "bulletList",
          "orderedList",
          "listItem",
        ],
        attributes: STYLE_ATTRS,
      },
      { types: ["link"], attributes: { style: keep("style") } },
    ];
  },
});

/** <span style> / <span class> / <font color>: text keeps its look. */
export const styledSpan = Mark.create({
  name: "styledSpan",
  // Nested spans (common in HTML from mail programs) must all survive; by default marks of one type replace
  // each other. Equal marks still merge.
  excludes: "",
  addAttributes() {
    return STYLE_ATTRS;
  },
  parseHTML() {
    return [
      {
        tag: "span",
        getAttrs: (el) =>
          !isOwnSpan(el) &&
          (el.hasAttribute("style") || el.hasAttribute("class"))
            ? null
            : false,
      },
      {
        tag: "font",
        getAttrs: (el) => {
          const css = [
            el.getAttribute("color") && `color:${el.getAttribute("color")}`,
            el.getAttribute("face") && `font-family:${el.getAttribute("face")}`,
          ]
            .filter(Boolean)
            .join(";");
          return css ? { style: css } : false;
        },
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", HTMLAttributes, 0];
  },
});

/** Inline tags without a toolbar button: the text stays editable and the tag is saved back as it was. */
const KEPT_INLINE = ["s", "strike", "del", "ins", "sub", "sup", "code"];

/** <s>, <del>, <sub>, <code>, ...: kept with their tag (and style/class), not reduced to plain text. */
export const keptInline = Mark.create({
  name: "keptInline",
  excludes: "",
  addAttributes() {
    return {
      ...STYLE_ATTRS,
      tag: {
        default: "span",
        parseHTML: (el: HTMLElement) => el.tagName.toLowerCase(),
        renderHTML: () => ({}),
      },
    };
  },
  parseHTML() {
    return KEPT_INLINE.map((tag) => ({ tag }));
  },
  renderHTML({ mark, HTMLAttributes }) {
    return [String(mark.attrs.tag), HTMLAttributes, 0];
  },
});

/** <div> (usually with style) around other content: a box whose content stays editable. */
export const styledBox = Node.create({
  name: "styledBox",
  group: "block",
  content: "block+",
  defining: true,
  addAttributes() {
    return STYLE_ATTRS;
  },
  parseHTML() {
    return [{ tag: "div", getAttrs: (el) => (isOwnSpan(el) ? false : null) }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", HTMLAttributes, 0];
  },
});
