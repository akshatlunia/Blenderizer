// Web search for local models, through Tavily with the user's own key.
// Claude and OpenAI search with their own tools instead.

export interface SearchResult {
  title: string;
  url: string;
  text: string;
}

const PROBLEMS: Record<number, string> = {
  401: "Tavily did not accept the search key. It can be changed under the AI model settings.",
  429: "Tavily is limiting how often this key can search. Try again in a minute.",
  432: "The Tavily key has used up its searches for now.",
  433: "The Tavily key has reached its spending limit.",
};

export async function searchTavily(
  key: string,
  query: string,
  signal: AbortSignal,
  baseURL = "https://api.tavily.com",
): Promise<SearchResult[]> {
  let response: Response;
  try {
    response = await fetch(`${baseURL}/search`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ query, max_results: 5 }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      redirect: "error", // never pass the key on to another address
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new Error("Could not reach the search service. Check the internet connection.", { cause: error });
  }
  if (!response.ok) throw new Error(PROBLEMS[response.status] ?? `The search service answered with error ${response.status}.`);
  const { results } = (await response.json()) as { results: { title: string; url: string; content: string }[] };
  return results.map(({ title, url, content }) => ({ title, url, text: content }));
}
