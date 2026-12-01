// The formatting buttons above the mail editor. Kept to what works in every mail program.
import type { Editor } from "@tiptap/core";

interface Tool {
  label: string;
  title: string;
  run: (editor: Editor) => void;
  active?: (editor: Editor) => boolean;
}

const TOOLS: (Tool | "|")[] = [
  {
    label: "Fett",
    title: "Markierten Text fett",
    run: (e) => e.chain().focus().toggleBold().run(),
    active: (e) => e.isActive("bold"),
  },
  {
    label: "Kursiv",
    title: "Markierten Text kursiv",
    run: (e) => e.chain().focus().toggleItalic().run(),
    active: (e) => e.isActive("italic"),
  },
  {
    label: "Überschrift",
    title: "Zeile als Überschrift",
    run: (e) => e.chain().focus().toggleHeading({ level: 2 }).run(),
    active: (e) => e.isActive("heading"),
  },
  {
    label: "• Liste",
    title: "Aufzählung",
    run: (e) => e.chain().focus().toggleBulletList().run(),
    active: (e) => e.isActive("bulletList"),
  },
  {
    label: "1. Liste",
    title: "Nummerierte Liste",
    run: (e) => e.chain().focus().toggleOrderedList().run(),
    active: (e) => e.isActive("orderedList"),
  },
  {
    label: "❝ Zitat",
    title: "Hervorgehobener Absatz",
    run: (e) => e.chain().focus().toggleBlockquote().run(),
    active: (e) => e.isActive("blockquote"),
  },
  {
    label: "― Linie",
    title: "Trennlinie einfügen",
    run: (e) => e.chain().focus().setHorizontalRule().run(),
  },
  {
    label: "Link",
    title: "Markierten Text verlinken",
    run: (e) => {
      if (e.isActive("link")) {
        e.chain().focus().unsetLink().run();
        return;
      }
      const url = window.prompt("Link-Adresse (z. B. https://example.org):");
      if (url && /^(https?:|mailto:)/i.test(url.trim()))
        e.chain().focus().setLink({ href: url.trim() }).run();
    },
    active: (e) => e.isActive("link"),
  },
  "|",
  {
    label: "↶ Rückgängig",
    title: "Letzte Änderung rückgängig machen",
    run: (e) => e.chain().focus().undo().run(),
  },
  {
    label: "↷ Wiederholen",
    title: "Rückgängig gemachte Änderung wiederholen",
    run: (e) => e.chain().focus().redo().run(),
  },
];

/** Builds the toolbar; `extra` buttons (e.g. "HTML bearbeiten") are appended after a separator. */
export function createToolbar(
  editor: Editor,
  extra: HTMLButtonElement[],
): { element: HTMLElement; setEnabled: (on: boolean) => void } {
  const element = document.createElement("div");
  element.className = "toolbar";
  const buttons: { button: HTMLButtonElement; tool: Tool }[] = [];

  const separator = () => {
    const sep = document.createElement("span");
    sep.className = "sep";
    element.append(sep);
  };
  for (const tool of TOOLS) {
    if (tool === "|") {
      separator();
      continue;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = tool.label;
    button.title = tool.title;
    button.addEventListener("click", () => tool.run(editor));
    element.append(button);
    buttons.push({ button, tool });
  }
  if (extra.length) {
    separator();
    element.append(...extra);
  }

  // Show which formatting the cursor is in.
  const refresh = () => {
    for (const { button, tool } of buttons)
      button.setAttribute(
        "aria-pressed",
        String(tool.active?.(editor) ?? false),
      );
  };
  editor.on("transaction", refresh);
  refresh();

  return {
    element,
    setEnabled: (on) => {
      for (const { button } of buttons) button.disabled = !on;
    },
  };
}
