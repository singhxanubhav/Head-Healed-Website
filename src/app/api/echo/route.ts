import { NextRequest, NextResponse, after } from "next/server";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { db } from "@/lib/db";
import { assessRisk } from "@/lib/safety/risk";
import {
  streamEchoReply,
  getActiveProvider,
  EchoLlmError,
  type ChatTurn,
} from "@/lib/ai/echo-llm";
import {
  buildEchoSystemPrompt,
  cleanEchoResponseText,
  CRISIS_RESPONSE_TEXT,
  CALM_FALLBACK_TEXT,
} from "@/lib/ai/echo-prompt";
import { DEFAULT_EMERGENCY_CONTACTS } from "@/components/emergency/emergency-provider";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

// ---------------------------------------------------------------------------
// Rate limiting: 20 messages per 10 minutes per IP/session
// ---------------------------------------------------------------------------
interface RateLimitEntry {
  timestamps: number[];
}
const rateLimitMap = new Map<string, RateLimitEntry>();
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MAX_MESSAGES_PER_WINDOW = 20;

function checkRateLimit(key: string): boolean {
  const now = Date.now();

  // Keep memory bounded on long-lived servers
  if (rateLimitMap.size > 5000) {
    for (const [k, v] of rateLimitMap) {
      if (v.timestamps.every((ts) => now - ts >= RATE_LIMIT_WINDOW_MS)) {
        rateLimitMap.delete(k);
      }
    }
  }

  const entry = rateLimitMap.get(key) || { timestamps: [] };
  entry.timestamps = entry.timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);

  if (entry.timestamps.length >= MAX_MESSAGES_PER_WINDOW) {
    return false;
  }

  entry.timestamps.push(now);
  rateLimitMap.set(key, entry);
  return true;
}

// ---------------------------------------------------------------------------
// Request schema
// Only the NEWEST user message is limited to 2000 chars (checked below).
// Past assistant replies can legitimately be longer, so they must not fail here.
// ---------------------------------------------------------------------------
const MAX_USER_MESSAGE_CHARS = 2000;
const MAX_HISTORY_MESSAGE_CHARS = 4000;
const MAX_HISTORY_MESSAGES = 12;

const ChatRequestSchema = z.object({
  sessionId: z.string().max(100).optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(20000), // empty strings are tolerated and filtered out below
      })
    )
    .min(1)
    .max(300),
  emotionSlug: z.string().max(100).optional(),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function withSessionCookie(
  res: NextResponse,
  existingCookie: string | undefined,
  sessionId: string
): NextResponse {
  if (!existingCookie) {
    res.cookies.set("hh_session_id", sessionId, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
      secure: process.env.NODE_ENV === "production",
    });
  }
  return res;
}

function calmFallbackMessage(isElevated: boolean): string {
  return isElevated
    ? `${CALM_FALLBACK_TEXT}\n\nIf you're carrying something really heavy right now, please remember you can always open the Emergency Support button below to find free, confidential helplines.`
    : CALM_FALLBACK_TEXT;
}

// ---------------------------------------------------------------------------
// POST /api/echo
// ---------------------------------------------------------------------------
export async function POST(req: NextRequest) {
  try {
    // 1. Identify session and IP for rate limiting
    const cookieSessionId = req.cookies.get("hh_session_id")?.value;
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    const rateLimitKey = `${cookieSessionId || "anon"}:${ip}`;

    if (!checkRateLimit(rateLimitKey)) {
      return NextResponse.json(
        {
          error: "rate_limit",
          message:
            "You’ve sent quite a few messages in a short time. Echo is here to help you pause and reflect at a calm pace. Please take a gentle breather and try again in a few minutes.",
        },
        { status: 429 }
      );
    }

    // 2. Validate input body
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: "invalid_json", message: "Something went wrong sending your message. Please try again." },
        { status: 400 }
      );
    }

    const parseResult = ChatRequestSchema.safeParse(body);
    if (!parseResult.success) {
      return NextResponse.json(
        {
          error: "invalid_input",
          message: "Something went wrong sending your message. Please try again.",
          details: parseResult.error.flatten(),
        },
        { status: 400 }
      );
    }

    const clientSessionId =
      parseResult.data.sessionId || cookieSessionId || randomUUID();

    // Only allow safe slugs into the system prompt
    const emotionSlug =
      parseResult.data.emotionSlug &&
      /^[a-z0-9-]{1,60}$/i.test(parseResult.data.emotionSlug)
        ? parseResult.data.emotionSlug
        : undefined;

    // Drop empty messages (e.g. an old failed reply stored in the browser)
    const trimmed = parseResult.data.messages
      .map((m) => ({ role: m.role, content: m.content.trim() }))
      .filter((m) => m.content.length > 0);

    let lastUserIndex = -1;
    for (let i = trimmed.length - 1; i >= 0; i--) {
      if (trimmed[i].role === "user") {
        lastUserIndex = i;
        break;
      }
    }

    if (lastUserIndex === -1) {
      return NextResponse.json(
        { error: "no_user_message", message: "A user message is required." },
        { status: 400 }
      );
    }

    const latestUserMessage = trimmed[lastUserIndex];
    if (latestUserMessage.content.length > MAX_USER_MESSAGE_CHARS) {
      return NextResponse.json(
        {
          error: "message_too_long",
          message: `Please keep each message under ${MAX_USER_MESSAGE_CHARS} characters.`,
        },
        { status: 400 }
      );
    }

    // History ends at the newest user message, capped to the last 12 messages
    const history: ChatTurn[] = trimmed
      .slice(0, lastUserIndex + 1)
      .slice(-MAX_HISTORY_MESSAGES)
      .map((m) => ({
        role: m.role,
        content: m.content.slice(0, MAX_HISTORY_MESSAGE_CHARS),
      }));

    // 3. LAYER 1: Server-side risk assessment
    const risk = assessRisk(latestUserMessage.content);

    // CRITICAL RISK: model call is completely bypassed
    if (risk.level === "critical") {
      after(() =>
        persistMessageAsync({
          sessionId: clientSessionId,
          userContent: latestUserMessage.content,
          assistantContent: CRISIS_RESPONSE_TEXT,
          riskFlagged: true,
          riskLevel: "HIGH",
        })
      );

      // NOTE: DEFAULT_EMERGENCY_CONTACTS lives in a client component file, so on the
      // server it may not be a real array. Guard it. (The chat UI opens its own
      // emergency modal and does not rely on this list.)
      let contacts: unknown[] = Array.isArray(DEFAULT_EMERGENCY_CONTACTS)
        ? DEFAULT_EMERGENCY_CONTACTS
        : [];
      try {
        const dbContacts = await db.emergencyContact.findMany({
          orderBy: { order: "asc" },
          take: 4,
        });
        if (dbContacts.length > 0) {
          contacts = dbContacts.map((c) => ({
            name: c.name,
            phone: c.phone,
            description: c.description,
            url: c.url,
            availableHours: c.availableHours,
            region: c.region,
          }));
        }
      } catch {
        // keep default contacts
      }

      return withSessionCookie(
        NextResponse.json(
          {
            escalate: true,
            level: "critical",
            message: CRISIS_RESPONSE_TEXT,
            contacts,
          },
          { status: 200 }
        ),
        cookieSessionId,
        clientSessionId
      );
    }

    // ELEVATED OR NONE: proceed to the model
    const isElevated = risk.level === "elevated";
    const systemPrompt = buildEchoSystemPrompt({
      emotionContext: emotionSlug,
      isElevatedRisk: isElevated,
    });

    if (!getActiveProvider()) {
      console.warn(
        "⚠️ [echo] Neither GEMINI_API_KEY nor OPENROUTER_API_KEY is configured. Returning supportive fallback message."
      );
      return withSessionCookie(
        NextResponse.json(
          {
            fallback: true,
            level: isElevated ? "elevated" : "none",
            message: calmFallbackMessage(isElevated),
          },
          { status: 200 }
        ),
        cookieSessionId,
        clientSessionId
      );
    }

    // Start the model stream and wait for the FIRST chunk.
    // If the provider fails (bad/expired key, quota, blocked, timeout), we find out
    // here and can return a clear JSON message instead of an empty stream.
    const iterator = streamEchoReply(systemPrompt, history);
    let firstChunk = "";
    try {
      let first = await iterator.next();
      while (!first.done && !first.value) {
        first = await iterator.next();
      }
      if (first.done) {
        throw new EchoLlmError("upstream", "Model returned an empty response");
      }
      firstChunk = first.value;
    } catch (err) {
      const kind = err instanceof EchoLlmError ? err.kind : "upstream";
      console.error(
        `[echo] Model call failed (${kind}):`,
        err instanceof Error ? err.message : err
      );

      if (kind === "rate_limited") {
        return withSessionCookie(
          NextResponse.json(
            {
              error: "ai_busy",
              message:
                "Echo is a little busy right now. Please take a slow breath and try again in a minute.",
            },
            { status: 429 }
          ),
          cookieSessionId,
          clientSessionId
        );
      }

      return withSessionCookie(
        NextResponse.json(
          {
            fallback: true,
            level: isElevated ? "elevated" : "none",
            message: calmFallbackMessage(isElevated),
          },
          { status: 200 }
        ),
        cookieSessionId,
        clientSessionId
      );
    }

    // Stream plain text to the browser
    const encoder = new TextEncoder();
    let fullText = firstChunk;
    let settled = false;
    let settle: (text: string) => void = () => {};
    const completion = new Promise<string>((resolve) => {
      settle = resolve;
    });
    const finish = () => {
      if (!settled) {
        settled = true;
        settle(fullText);
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(firstChunk));
      },
      async pull(controller) {
        try {
          const { done, value } = await iterator.next();
          if (done) {
            finish();
            controller.close();
            return;
          }
          if (value) {
            fullText += value;
            controller.enqueue(encoder.encode(value));
          }
        } catch (err) {
          console.error("[echo] Stream interrupted:", err);
          finish();
          controller.close();
        }
      },
      async cancel() {
        finish();
        try {
          await iterator.return(undefined);
        } catch {
          // ignore
        }
      },
    });

    // Persist after the response has finished (never blocks or fails the chat)
    after(async () => {
      const text = await completion;
      const cleanText = cleanEchoResponseText(text);
      await persistMessageAsync({
        sessionId: clientSessionId,
        userContent: latestUserMessage.content,
        assistantContent: cleanText || text,
        riskFlagged: isElevated,
        riskLevel: isElevated ? "MEDIUM" : "NONE",
      });
    });

    return withSessionCookie(
      new NextResponse(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
          "x-echo-risk": risk.level,
        },
      }),
      cookieSessionId,
      clientSessionId
    );
  } catch (err: unknown) {
    console.error("Echo Route Handler error:", err);
    return NextResponse.json(
      { fallback: true, message: CALM_FALLBACK_TEXT },
      { status: 200 }
    );
  }
}

// ---------------------------------------------------------------------------
// Persistence (best effort)
// ---------------------------------------------------------------------------
interface PersistMessageParams {
  sessionId: string;
  userContent: string;
  assistantContent: string;
  riskFlagged: boolean;
  riskLevel: "NONE" | "LOW" | "MEDIUM" | "HIGH";
}

async function persistMessageAsync({
  sessionId,
  userContent,
  assistantContent,
  riskFlagged,
  riskLevel,
}: PersistMessageParams) {
  try {
    await db.chatSession.upsert({
      where: { id: sessionId },
      create: { id: sessionId, riskLevel },
      update: { riskLevel, updatedAt: new Date() },
    });

    await db.chatMessage.create({
      data: { sessionId, role: "user", content: userContent, riskFlagged },
    });

    await db.chatMessage.create({
      data: { sessionId, role: "assistant", content: assistantContent, riskFlagged: false },
    });
  } catch (err) {
    // Never fail the user's request if logging fails
    console.error("Failed to persist anonymous chat session:", err);
  }
}