// Draws the conversation.
import type { ChatEvent } from "../shared.ts";
import { byId, formatText, make } from "./dom.ts";

const log = byId("log");
const scroll = byId("scroll");
const working = byId("working");

let reply: { element: HTMLElement; text: string } | null = null;
const steps = new Map<string, { element: HTMLDetailsElement; mark: HTMLElement }>();
const approvals = new Map<string, HTMLElement>();
/** Buttons that put the scene back, by saved copy. */
const restores = new Map<string, HTMLButtonElement>();
let lastUserMessage: HTMLElement | null = null;
let onRestore: (copy: string) => void = () => {};

/** Follows new content, unless the user has scrolled up to read. */
function add(change: () => void): void {
  const atEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 60;
  change();
  if (atEnd) scroll.scrollTop = scroll.scrollHeight;
}

export function clearLog(): void {
  log.replaceChildren();
  steps.clear();
  approvals.clear();
  restores.clear();
  reply = lastUserMessage = null;
}

export function setRestoreHandler(handler: (copy: string) => void): void {
  onRestore = handler;
}

/** The scene can only be put back while nothing else is going on. */
export function enableRestores(on: boolean): void {
  for (const button of restores.values()) button.disabled = !on;
}

function restoreButton(copy: string, label: string): HTMLButtonElement {
  const button = make("button", "link", label);
  button.type = "button";
  button.disabled = true; // until the request ends
  button.addEventListener("click", () => onRestore(copy));
  restores.set(copy, button);
  return button;
}

export function showNotice(text: string, error = false): void {
  reply = null;
  add(() => log.append(make("p", error ? "notice error" : "notice", text)));
}

export function showEvent(event: ChatEvent): void {
  switch (event.type) {
    case "user":
      reply = null;
      lastUserMessage = make("div", "user", make("p", "", event.text));
      log.append(lastUserMessage);
      scroll.scrollTop = scroll.scrollHeight;
      return;
    case "copy":
      return add(() => lastUserMessage?.append(restoreButton(event.id, "Go back to before this")));
    case "copies-deleted":
      for (const id of event.ids) {
        restores.get(id)?.remove();
        restores.delete(id);
      }
      return;
    case "restored": {
      reply = null;
      const notice = make("p", "notice", event.text, " ");
      if (event.copy) notice.append(restoreButton(event.copy, "Undo this"));
      return add(() => log.append(notice));
    }
    case "exported": {
      reply = null;
      const button = make("button", "link", "Show in folder");
      button.type = "button";
      button.addEventListener("click", () => void window.blenderizer.showExport(event.path));
      return add(() => log.append(make("p", "notice", event.text, " ", button)));
    }
    case "text":
      return showText(event.text);
    case "step": {
      reply = null;
      const mark = make("span", "mark", "●");
      const element = make("details", "step running", make("summary", "", mark, make("span", "", event.label)));
      if (event.code) element.append(make("pre", "", event.code));
      steps.set(event.id, { element, mark });
      return add(() => log.append(element));
    }
    case "step-done": {
      const step = steps.get(event.id);
      if (!step) return;
      step.element.classList.remove("running");
      step.mark.textContent = event.failed ? "✕" : "✓";
      step.mark.title = event.failed ? "Did not work" : "Done";
      return add(() => {
        step.element.append(make("pre", "", ...formatText(event.detail)));
        if (event.pictures.length) step.element.after(showPictures(event.pictures));
      });
    }
    case "approval":
      return showApproval(event);
    case "approval-done":
      approvals.get(event.id)?.remove();
      approvals.delete(event.id);
      updateWorking();
      return;
    case "notice":
      return showNotice(event.text);
    case "error":
      return showNotice(event.text, true);
  }
}

function showText(text: string): void {
  if (!reply) {
    if (!text.trim()) return;
    reply = { element: make("p", "reply"), text: "" };
    log.append(reply.element);
    text = text.trimStart();
  }
  const { element } = reply;
  reply.text += text;
  const all = reply.text;
  add(() => element.replaceChildren(...formatText(all)));
}

function showPictures(pictures: { mediaType: string; data: string }[]): HTMLElement {
  return make(
    "div",
    "pictures",
    ...pictures.map(({ mediaType, data }) => {
      if (!data) return make("span", "gone", "Picture deleted");
      const image = make("img");
      image.src = `data:${mediaType};base64,${data}`;
      image.alt = "The model in Blender";
      const button = make("button", "", image);
      button.type = "button";
      button.title = "Make larger or smaller";
      button.addEventListener("click", () => button.classList.toggle("large"));
      return button;
    }),
  );
}

function showApproval({ id, reasons, code }: Extract<ChatEvent, { type: "approval" }>): void {
  const allow = make("button", "quiet allow", "Allow once");
  const refuse = make("button", "quiet refuse", "Don't allow");
  allow.addEventListener("click", () => void window.blenderizer.answerApproval(id, true));
  refuse.addEventListener("click", () => void window.blenderizer.answerApproval(id, false));
  const card = make(
    "div",
    "approval",
    make("p", "", "This step needs your permission, because its script:"),
    make("ul", "", ...reasons.map((reason) => make("li", "", reason))),
    make("details", "", make("summary", "", "Show the script"), make("pre", "", code)),
    make("div", "row", allow, refuse),
  );
  approvals.set(id, card);
  updateWorking();
  add(() => log.append(card));
}

let started = 0;
let timer: ReturnType<typeof setInterval> | undefined;

/** Models can think for minutes without a word, so the time shows that it is alive. */
function updateWorking(): void {
  const seconds = Math.floor((Date.now() - started) / 1000);
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  working.textContent = approvals.size ? "Waiting for your answer" : `Working… ${time}`;
}

export function showWorking(on: boolean): void {
  clearInterval(timer);
  if (on) {
    started = Date.now();
    timer = setInterval(updateWorking, 1000);
    updateWorking();
  }
  add(() => (working.hidden = !on));
}
