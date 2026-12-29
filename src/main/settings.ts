// The user's choice of model. API keys are encrypted before they are written.
import { readFile, rename, writeFile } from "node:fs/promises";
import type { CleanUp, ProviderId, ProviderSettings, Settings } from "../shared.ts";

/** Electron's safeStorage, which uses Windows' own protection for this account. */
export interface Cipher {
  isEncryptionAvailable(): boolean;
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
}

interface Stored {
  model: string;
  url: string;
  images: boolean;
  web: boolean;
  /** Encrypted, base64. */
  key: string;
  searchKey: string;
}

interface File {
  provider: ProviderId | null;
  providers: Record<ProviderId, Stored>;
  cleanUp: CleanUp;
}

const blank = (): Stored => ({ model: "", url: "", images: true, web: true, key: "", searchKey: "" });

export class SettingsStore {
  readonly #path: string;
  readonly #cipher: Cipher;
  #file: File = {
    provider: null,
    providers: { claude: blank(), openai: blank(), local: { ...blank(), url: "http://localhost:11434/v1" } },
    cleanUp: "ask",
  };

  constructor(path: string, cipher: Cipher) {
    this.#path = path;
    this.#cipher = cipher;
  }

  async load(): Promise<void> {
    try {
      const saved = JSON.parse(await readFile(this.#path, "utf8")) as File;
      for (const id of Object.keys(this.#file.providers) as ProviderId[]) {
        Object.assign(this.#file.providers[id], saved.providers?.[id]);
      }
      if (/^(ask|keep|delete)$/.test(saved.cleanUp)) this.#file.cleanUp = saved.cleanUp;
      this.#file.provider = saved.provider && saved.provider in this.#file.providers ? saved.provider : null;
    } catch {
      // Not there yet, or unreadable: start from the defaults.
    }
  }

  view(): Settings {
    const show = ({ key, searchKey, ...rest }: Stored): ProviderSettings => ({ ...rest, hasKey: !!key, hasSearchKey: !!searchKey });
    const { provider, providers, cleanUp } = this.#file;
    const { claude, openai, local } = providers;
    return { provider, providers: { claude: show(claude), openai: show(openai), local: show(local) }, cleanUp };
  }

  key(provider: ProviderId, kind: "key" | "searchKey" = "key"): string {
    const key = this.#file.providers[provider][kind];
    if (!key) return "";
    try {
      return this.#cipher.decryptString(Buffer.from(key, "base64"));
    } catch {
      return ""; // copied from another computer or Windows account
    }
  }

  /** Saves this provider, with its keys not yet encrypted, and makes it the one in use. */
  async use(provider: ProviderId, values: Stored): Promise<void> {
    if ((values.key || values.searchKey) && !this.#cipher.isEncryptionAvailable()) {
      throw new Error("Windows could not encrypt the API key, so it was not saved.");
    }
    const encrypt = (key: string) => (key ? this.#cipher.encryptString(key).toString("base64") : "");
    this.#file.providers[provider] = { ...values, key: encrypt(values.key), searchKey: encrypt(values.searchKey) };
    this.#file.provider = provider;
    await this.#save();
  }

  async setCleanUp(choice: CleanUp): Promise<void> {
    this.#file.cleanUp = choice;
    await this.#save();
  }

  async #save(): Promise<void> {
    await writeFile(`${this.#path}.new`, JSON.stringify(this.#file, null, 2));
    await rename(`${this.#path}.new`, this.#path);
  }
}
