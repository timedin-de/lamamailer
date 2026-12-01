// Conversion between the mail HTML the server stores and the HTML the editor works with.
//   mail:   <p>Hallo {first_name}</p><style>…</style>
//   editor: <p>Hallo <span data-ph="{first_name}"></span></p><div data-raw="<style>…</style>"></div>
import { PLACEHOLDER } from "./placeholder.ts";
import { RAW_SELECTOR } from "./raw-html.ts";

/** Parses an HTML fragment as body content (a leading <style> would otherwise move to <head> and be lost). */
const parse = (html: string) =>
  new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");

/**
 * Mail HTML -> editor HTML: {codes} in the text become chip markup. Text inside raw elements (CSS, tables, ...)
 * and attributes (href="{site_url}") stay as they are, because those are saved back unchanged.
 */
export function toEditorHtml(html: string): string {
  const doc = parse(html);
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) {
    const text = walker.currentNode as Text;
    if (!text.parentElement?.closest(RAW_SELECTOR)) texts.push(text);
  }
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

/** Editor HTML -> mail HTML: chips become {codes} again, raw blocks their original HTML. */
export function toMailHtml(html: string): string {
  const doc = parse(html);
  for (const el of doc.body.querySelectorAll<HTMLElement>("span[data-ph]"))
    el.replaceWith(el.dataset.ph ?? "");
  // The editor needs a paragraph inside every list item; in a mail it would add extra spacing.
  for (const li of doc.body.querySelectorAll("li")) {
    const only = li.children.length === 1 ? li.firstElementChild : null;
    if (only?.tagName === "P" && only.attributes.length === 0)
      only.replaceWith(...only.childNodes);
  }
  // Last, so the cleanups above never touch HTML that is kept unchanged.
  for (const el of doc.body.querySelectorAll<HTMLElement>("[data-raw]")) {
    const original = doc.createElement("template");
    original.innerHTML = el.dataset.raw ?? "";
    el.replaceWith(original.content);
  }
  // The editor adds an empty line after a locked block at the end (so the cursor can go there): not part of the mail.
  let last = doc.body.lastElementChild;
  while (last?.tagName === "P" && last.innerHTML === "") {
    last.remove();
    last = doc.body.lastElementChild;
  }
  return doc.body.innerHTML;
}
