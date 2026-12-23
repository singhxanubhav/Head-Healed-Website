import "server-only";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

export type EchoLlmErrorKind =
  | "not_configured"
  | "rate_limited"
  | "blocked"
  | "upstream";

export class EchoLlmError extends Error {
  kind: EchoLlmErrorKind;
  status?: number;
  constructor(kind: EchoLlmErrorKind, message: string, status?: number) {
    super(message);
    this.name = "EchoLlmError";
    this.kind = kind;
    this.status = status;
  }
}

export const ECHO_MODEL_SETTINGS = {
  temperature: 0.6,
  maxOutputTokens: 1024,
} as const;

const REQUEST_TIMEOUT_MS = 45_000;
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_OPENROUTER_MODEL = "google/gemini-3.5-flash-lite";

export type EchoProvider = "gemini" | "openrouter";

/** Reads an env var, trimming whitespace and accidental surrounding quotes. */
function readEnv(name: string): string {
  const raw = process.env[name];
  if (!raw) return "";
  return raw.trim().replace(/^["']+|["']+$/g, "").trim();
}

export function getActiveProvider(): EchoProvider | null {
  if (readEnv("GEMINI_API_KEY")) return "gemini";
  if (readEnv("OPENROUTER_API_KEY")) return "openrouter";
  return null;
}

/**
 * Drops empty messages, makes sure the conversation starts with a user turn,
 * and merges consecutive turns from the same role (providers expect alternation).
 */
export function normalizeTurns(messages: ChatTurn[]): ChatTurn[] {
  const out: ChatTurn[] = [];
  for (const m of messages) {
    const content = m.content.trim();
    if (!content) continue;
    const last = out[out.length - 1];
    if (!last && m.role !== "user") continue;
    if (last && last.role === m.role) {
      last.content += `\n\n${content}`;
      continue;
    }
    out.push({ role: m.role, content });
  }
  return out;
}

function extractData(line: string): string | null {
  if (!line.startsWith("data:")) return null;
  const payload = line.slice(5).trim();
  return payload || null;
}

/** Minimal Server-Sent-Events reader: yields the payload of each `data:` line. */
async function* readSse(
  body: ReadableStream<Uint8Array>
): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
        buffer = buffer.slice(newlineIndex + 1);
        const payload = extractData(line);
        if (payload) yield payload;
        newlineIndex = buffer.indexOf("\n");
      }
    }
    const tail = extractData((buffer + decoder.decode()).replace(/\r$/, ""));
    if (tail) yield tail;
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
}

async function buildHttpError(
  provider: string,
  res: Response
): Promise<EchoLlmError> {
  let detail = "";
  try {
    detail = (await res.text()).slice(0, 600);
  } catch {
    // ignore
  }
  // Server log only. The API key is never included.
  console.error(`[echo] ${provider} request failed: HTTP ${res.status} ${detail}`);

  if (res.status === 429) {
    return new EchoLlmError("rate_limited", `${provider} quota/rate limit reached`, 429);
  }
  const badKey =
    res.status === 401 ||
    res.status === 403 ||
    (res.status === 400 && /api key|API_KEY_INVALID|expired/i.test(detail));
  if (badKey) {
    return new EchoLlmError(
      "not_configured",
      `${provider} rejected the API key (HTTP ${res.status}). Check that it is valid and not expired.`,
      res.status
    );
  }
  return new EchoLlmError("upstream", `${provider} error (HTTP ${res.status})`, res.status);
}

/* ----------------------------- Gemini ----------------------------- */

interface GeminiChunk {
  candidates?: {
    content?: { parts?: { text?: string; thought?: boolean }[] };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  error?: { message?: string };
}

const GEMINI_SAFETY_SETTINGS = [
  { category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  { category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_MEDIUM_AND_ABOVE" },
  // Emotional-support conversations can mention hard topics; only block the most severe.
  { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" },
];

// async function* streamGemini(
//   system: string,
//   turns: ChatTurn[]
// ): AsyncGenerator<string> {
//   const apiKey = readEnv("GEMINI_API_KEY");
//   const model = readEnv("GEMINI_MODEL") || DEFAULT_GEMINI_MODEL;
//   const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
//     model
//   )}:streamGenerateContent?alt=sse`;

async function* streamGemini(
  system: string,
  turns: ChatTurn[],
  modelOverride?: string
): AsyncGenerator<string> {
  const apiKey = readEnv("GEMINI_API_KEY");
  const model = modelOverride || readEnv("GEMINI_MODEL") || DEFAULT_GEMINI_MODEL;
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:streamGenerateContent?alt=sse`;

  const generationConfig: Record<string, unknown> = {
    temperature: ECHO_MODEL_SETTINGS.temperature,
    maxOutputTokens: ECHO_MODEL_SETTINGS.maxOutputTokens,
  };
  // Gemini 2.5 Flash "thinking" tokens would eat the output budget; turn them off.
  if (model.startsWith("gemini-2.5-flash")) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: turns.map((t) => ({
        role: t.role === "assistant" ? "model" : "user",
        parts: [{ text: t.content }],
      })),
      generationConfig,
      safetySettings: GEMINI_SAFETY_SETTINGS,
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });

  if (!res.ok || !res.body) throw await buildHttpError("Gemini", res);

  let yielded = false;
  let blockReason: string | undefined;
  let finishReason: string | undefined;

  for await (const payload of readSse(res.body)) {
    let chunk: GeminiChunk;
    try {
      chunk = JSON.parse(payload) as GeminiChunk;
    } catch {
      continue;
    }
    if (chunk.error) {
      throw new EchoLlmError("upstream", chunk.error.message || "Gemini stream error");
    }
    if (chunk.promptFeedback?.blockReason) {
      blockReason = chunk.promptFeedback.blockReason;
    }
    const candidate = chunk.candidates?.[0];
    if (
      candidate?.finishReason &&
      candidate.finishReason !== "STOP" &&
      candidate.finishReason !== "MAX_TOKENS"
    ) {
      finishReason = candidate.finishReason;
    }
    for (const part of candidate?.content?.parts ?? []) {
      if (typeof part.text === "string" && part.text && !part.thought) {
        yielded = true;
        yield part.text;
      }
    }
  }

  if (!yielded) {
    throw new EchoLlmError(
      "blocked",
      `Gemini returned no text (block=${blockReason ?? "none"}, finish=${finishReason ?? "none"})`
    );
  }
}

/* --------------------------- OpenRouter --------------------------- */

interface OpenRouterChunk {
  choices?: { delta?: { content?: string | null } }[];
  error?: { message?: string };
}

async function* streamOpenRouter(
  system: string,
  turns: ChatTurn[]
): AsyncGenerator<string> {
  const apiKey = readEnv("OPENROUTER_API_KEY");
  const model = readEnv("OPENROUTER_MODEL") || DEFAULT_OPENROUTER_MODEL;

  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
      "HTTP-Referer": readEnv("NEXT_PUBLIC_SITE_URL") || "https://heardandhealed.org",
      "X-Title": "Heard & Healed",
    },
    body: JSON.stringify({
      model,
      stream: true,
      temperature: ECHO_MODEL_SETTINGS.temperature,
      max_tokens: ECHO_MODEL_SETTINGS.maxOutputTokens,
      messages: [{ role: "system", content: system }, ...turns],
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    cache: "no-store",
  });

  if (!res.ok || !res.body) throw await buildHttpError("OpenRouter", res);

  let yielded = false;
  for await (const payload of readSse(res.body)) {
    if (payload === "[DONE]") break;
    let chunk: OpenRouterChunk;
    try {
      chunk = JSON.parse(payload) as OpenRouterChunk;
    } catch {
      continue;
    }
    if (chunk.error) {
      throw new EchoLlmError("upstream", chunk.error.message || "OpenRouter stream error");
    }
    const delta = chunk.choices?.[0]?.delta?.content;
    if (typeof delta === "string" && delta) {
      yielded = true;
      yield delta;
    }
  }

  if (!yielded) {
    throw new EchoLlmError("blocked", "OpenRouter returned no text");
  }
}

/* ------------------------------ Public ------------------------------ */

/** Streams Echo's reply as plain text chunks. Throws EchoLlmError on failure. */
export async function* streamEchoReply(
  system: string,
  messages: ChatTurn[]
): AsyncGenerator<string> {
  const provider = getActiveProvider();
  if (!provider) {
    throw new EchoLlmError("not_configured", "No GEMINI_API_KEY or OPENROUTER_API_KEY is set");
  }
  const turns = normalizeTurns(messages);
  if (turns.length === 0) {
    throw new EchoLlmError("upstream", "No usable messages to send");
  }
  if (provider === "gemini") {
    try {
      yield* streamGemini(system, turns);
    } catch (err) {
      // A 404 is thrown before any text is yielded, so retrying can't duplicate output.
      if (err instanceof EchoLlmError && err.status === 404) {
        console.warn("[echo] Gemini model returned 404, retrying with gemini-flash-lite-latest");
        yield* streamGemini(system, turns, "gemini-flash-lite-latest");
      } else {
        throw err;
      }
    }
  } else {
    yield* streamOpenRouter(system, turns);
  }
}