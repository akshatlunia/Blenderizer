export const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function make<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = "",
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  element.append(...children);
  return element;
}

/** Opens in a window of the app, not in the user's browser. */
function link(name: string, url: string): HTMLElement {
  const element = make("a", "", name);
  element.href = url;
  element.title = url;
  element.addEventListener("click", (event) => {
    event.preventDefault();
    void window.blenderizer.openLink(url);
  });
  return element;
}

/** Shows **bold**, `code` and links. Everything else stays as text, never as HTML. */
export function formatText(text: string): Node[] {
  return text.split(/(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()[\]"'`]*[^\s<>()[\]"'`.,;:!?])/).map((part) => {
    const named = part.match(/^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/);
    if (named) return link(named[1]!, named[2]!);
    if (/^https?:\/\/\S+$/.test(part)) return link(part, part);
    if (part.length > 4 && part.startsWith("**") && part.endsWith("**")) return make("strong", "", part.slice(2, -2));
    if (part.length > 2 && part.startsWith("`") && part.endsWith("`")) return make("code", "", part.slice(1, -1));
    return document.createTextNode(part);
  });
}
