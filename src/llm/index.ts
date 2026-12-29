import type { ProviderId } from "../shared.ts";
import { ClaudeChat, listClaudeModels } from "./claude.ts";
import { LocalChat, listLocalModels } from "./local.ts";
import { OpenAIChat, listOpenAIModels } from "./openai.ts";
import type { ChatModel, ChatOptions, ModelList } from "./types.ts";

export function createChat(provider: ProviderId, options: ChatOptions): ChatModel {
  if (provider === "claude") return new ClaudeChat(options);
  if (provider === "openai") return new OpenAIChat(options);
  return new LocalChat(options);
}

export function listModels(provider: ProviderId, apiKey: string, url: string): Promise<ModelList> {
  if (provider === "claude") return listClaudeModels(apiKey);
  if (provider === "openai") return listOpenAIModels(apiKey);
  return listLocalModels(url, apiKey);
}

const NAMES: Record<ProviderId, string> = { claude: "Claude", openai: "OpenAI", local: "The model server" };

/** Turns a failed request into something the user can act on. */
export function explainError(provider: ProviderId, error: unknown): string {
  const { status, code, message, name } = error as { status?: number; code?: string | null; message: string; name?: string };
  const who = NAMES[provider];
  if (status === 401) {
    return provider === "local" ? "The model server wants an API key, or did not accept this one." : `${who} did not accept the API key. Check it in Settings.`;
  }
  if (code === "insufficient_quota" || /credit balance/i.test(message)) {
    return `Your ${who} API account is out of credit. Add credit on the provider's billing page, then try again.`;
  }
  if (status === 400 && /web (search|fetch)[^.]*not (enabled|available|supported)/i.test(message)) {
    return `This ${who} account or model does not allow web search. Turn off "Let it use the web" in the AI model settings, then try again.`;
  }
  if (status === 403) return `${who} does not allow this API key to do that. ${message}`;
  if (status === 404) return `${who} does not have this model, or the address is wrong. Check Settings.`;
  if (status === 429) return `${who} is limiting how often this account can ask. Wait a minute, then try again.`;
  if (status && status >= 500) return `${who} is having problems. Try again in a moment. (${message})`;
  if (/context|too long|too large/i.test(message) && status === 400) {
    return `This chat is too long for the model. Start a new chat. (${message})`;
  }
  if (!status && /connection|timed out|fetch failed/i.test(`${name} ${message}`)) {
    return provider === "local"
      ? "Could not reach the model server. Check that it is running and that the address in Settings is right."
      : `Could not reach ${who}. Check your internet connection.`;
  }
  return message;
}
