// Applies the <style> blocks of a mail text inside the editor, so classes look there as they will in the mail.
// The rules are nested under the editor (native CSS nesting), so they cannot restyle the admin page.
import type { Editor } from "@tiptap/core";

export function applyMailCss(editor: Editor, root: HTMLElement): void {
  const style = document.createElement("style");
  root.append(style);
  const update = () => {
    const css: string[] = [];
    editor.state.doc.descendants((node) => {
      const html = String(node.attrs.html ?? "");
      if (node.type.name === "rawBlock" && /^<style\b/i.test(html)) {
        const tpl = document.createElement("template");
        tpl.innerHTML = html;
        css.push(tpl.content.firstElementChild?.textContent ?? "");
      }
    });
    style.textContent = css.length
      ? `.editor .ProseMirror { ${css.join("\n")} }`
      : "";
  };
  editor.on("update", update);
  update();
}
