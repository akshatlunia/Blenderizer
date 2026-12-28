// The user's choice of model. API keys are encrypted before they are written.
import { readFile, rename, writeFile } from "node:fs/promises";
import type { ProviderId, ProviderSettings, Settings } from "../shared.ts";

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
  /** Encrypted, base64. */
  key: string;
}

interface File {
  provider: ProviderId | null;
  providers: Record<ProviderId, Stored>;
}

const blank = (): Stored => ({ model: "", url: "", images: true, key: "" });

export class SettingsStore {
  readonly #path: string;
  readonly #cipher: Cipher;
  #file: File = {
    provider: null,
    providers: { claude: blank(), openai: blank(), local: { ...blank(), url: "http://localhost:11434/v1" } },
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
      this.#file.provider = saved.provider && saved.provider in this.#file.providers ? saved.provider : null;
    } catch {
      // Not there yet, or unreadable: start from the defaults.
    }
  }

  view(): Settings {
    const show = ({ model, url, images, key }: Stored): ProviderSettings => ({ model, url, images, hasKey: !!key });
    const { claude, openai, local } = this.#file.providers;
    return { provider: this.#file.provider, providers: { claude: show(claude), openai: show(openai), local: show(local) } };
  }

  key(provider: ProviderId): string {
    const { key } = this.#file.providers[provider];
    if (!key) return "";
    try {
      return this.#cipher.decryptString(Buffer.from(key, "base64"));
    } catch {
      return ""; // copied from another computer or Windows account
    }
  }

  /** Saves this provider and makes it the one in use. */
  async use(provider: ProviderId, values: { model: string; url: string; images: boolean; key: string }): Promise<void> {
    if (values.key && !this.#cipher.isEncryptionAvailable()) {
      throw new Error("Windows could not encrypt the API key, so it was not saved.");
    }
    const key = values.key ? this.#cipher.encryptString(values.key).toString("base64") : "";
    this.#file.providers[provider] = { ...values, key };
    this.#file.provider = provider;
    await writeFile(`${this.#path}.new`, JSON.stringify(this.#file, null, 2));
    await rename(`${this.#path}.new`, this.#path);
  }
}
