// What a local model can do on the web during one chat.
import type { SearchResult } from "./search.ts";

export interface Page {
  title: string;
  url: string;
  text: string;
}

export interface WebOptions {
  /** Null without a search key. Reading pages still works. */
  search: ((query: string, signal: AbortSignal) => Promise<SearchResult[]>) | null;
  read(url: string, signal: AbortSignal): Promise<Page>;
  /** Addresses from earlier in a reopened chat. */
  known?: string[];
}

/** About 3,000 tokens, because local models have little room. */
const MAX_TEXT = 12_000;

const withoutFragment = (url: string) => (URL.canParse(url) ? new URL(url).href.replace(/#.*$/, "") : url);

export class WebAccess {
  readonly #options: WebOptions;
  readonly #known: Set<string>;

  constructor(options: WebOptions) {
    this.#options = options;
    this.#known = new Set(options.known);
  }

  get known(): string[] {
    return [...this.#known];
  }

  get canSearch(): boolean {
    return !!this.#options.search;
  }

  /** Lets the model open the addresses in this text. */
  allowFrom(text: string): void {
    for (const [url] of text.matchAll(/https?:\/\/[^\s<>"'`]+/g)) this.#known.add(withoutFragment(url.replace(/[).,;:!?\]]+$/, "")));
  }

  async search(query: string, signal: AbortSignal): Promise<SearchResult[]> {
    const results = await this.#options.search!(query, signal);
    for (const { url } of results) this.#known.add(withoutFragment(url));
    return results;
  }

  /**
   * Only opens addresses that came from the user, a search or another page.
   * A page could otherwise tell the model to put something private in an
   * address and open it.
   */
  async read(url: string, signal: AbortSignal): Promise<Page> {
    if (!this.#known.has(withoutFragment(url))) {
      throw new Error("That address did not come from the user, a search or a page you have read, so it was not opened. Search for the page instead.");
    }
    const page = await this.#options.read(url, signal);
    this.allowFrom(page.text);
    const more = page.text.length - MAX_TEXT;
    return { ...page, text: more > 0 ? `${page.text.slice(0, MAX_TEXT)}\n(${more} more characters not shown)` : page.text };
  }
}
