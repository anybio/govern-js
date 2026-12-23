// The OpenAI Chat Completions wire shapes the platform sends and expects.
// `agent.think.provider.type: "open_ai"` means "the endpoint behaves like
// OpenAI's Chat Completions API", so this file reads that request and writes
// that response, in both forms: one JSON `chat.completion`, or server-sent
// events (`chat.completion.chunk` lines ending with `data: [DONE]`).

import { randomUUID } from "node:crypto";

import type { ModelMessage } from "ai";

export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: unknown;
}

export interface ChatRequest {
  model: string | undefined;
  messages: ChatMessage[];
  temperature: number | undefined;
  stream: boolean;
  /** The tool names the request offers (`tools[].function.name`). */
  toolNames: string[];
}

export class BadRequest extends Error {}

/** A call has at most a few hundred turns; a history longer than this is not one call. */
export const MAX_MESSAGES = 600;
/** Characters in one message's text, for every role but system and developer (tool results included). */
export const MAX_MESSAGE_CHARS = 32_000;
/** Characters in one system or developer message: the clinic's prompt, which a custom endpoint may make long. */
export const MAX_SYSTEM_CHARS = 200_000;
export const MAX_TOOLS = 64;

export function parseChatRequest(body: unknown): ChatRequest {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new BadRequest("The body must be a JSON object.");
  const raw = body as Record<string, unknown>;
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) throw new BadRequest("messages must be a non-empty array.");
  if (raw.messages.length > MAX_MESSAGES) throw new BadRequest(`messages must hold at most ${MAX_MESSAGES} entries.`);
  if (Array.isArray(raw.tools) && raw.tools.length > MAX_TOOLS) throw new BadRequest(`tools must hold at most ${MAX_TOOLS} entries.`);
  const messages: ChatMessage[] = raw.messages.map((message, index) => {
    if (!message || typeof message !== "object" || typeof (message as ChatMessage).role !== "string") {
      throw new BadRequest(`messages[${index}] must be an object with a role.`);
    }
    const role = (message as ChatMessage).role;
    const system = role === "system" || role === "developer";
    const limit = system ? MAX_SYSTEM_CHARS : MAX_MESSAGE_CHARS;
    if (contentText((message as ChatMessage).content).length > limit) {
      throw new BadRequest(`${system ? "A system message" : "A message"} must be at most ${limit} characters.`);
    }
    return message as ChatMessage;
  });
  if (raw.stream !== undefined && raw.stream !== null && typeof raw.stream !== "boolean") {
    throw new BadRequest("stream must be a boolean.");
  }
  let temperature: number | undefined;
  if (raw.temperature !== undefined && raw.temperature !== null) {
    if (typeof raw.temperature !== "number" || !Number.isFinite(raw.temperature)) throw new BadRequest("temperature must be a number.");
    temperature = raw.temperature;
  }
  const toolNames: string[] = [];
  if (Array.isArray(raw.tools)) {
    for (const tool of raw.tools) {
      const name = (tool as { function?: { name?: unknown } } | null)?.function?.name;
      if (typeof name === "string") toolNames.push(name);
    }
  }
  return {
    model: typeof raw.model === "string" ? raw.model : undefined,
    messages,
    temperature,
    stream: raw.stream === true,
    toolNames,
  };
}

/** The text of a message's content: a string, or the text parts of a content array. */
export function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        const p = part as { type?: unknown; text?: unknown } | null;
        return p && p.type === "text" && typeof p.text === "string" ? p.text : "";
      })
      .join("");
  }
  return "";
}

/** The patient's last utterance: the last `user` message, scanning back past any tool traffic. */
export function lastUserText(messages: readonly ChatMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message?.role === "user") return contentText(message.content).trim();
  }
  return undefined;
}

/** How many patient lines the history carries before the last one. */
export function earlierUserLineCount(messages: readonly ChatMessage[]): number {
  return Math.max(0, messages.filter((message) => message.role === "user").length - 1);
}

/** How many assistant replies the history already carries. */
export function assistantCount(messages: readonly ChatMessage[]): number {
  return messages.filter((message) => message.role === "assistant").length;
}

/**
 * The history as model messages: system text joined into one prompt, user
 * and assistant text in order. Tool calls and tool results are left out; the
 * model in this example has no tools.
 */
export function toModelMessages(messages: readonly ChatMessage[]): { system: string | undefined; messages: ModelMessage[] } {
  const system: string[] = [];
  const out: ModelMessage[] = [];
  for (const message of messages) {
    const text = contentText(message.content).trim();
    if (message.role === "system" || message.role === "developer") {
      if (text) system.push(text);
    } else if (message.role === "user") {
      if (text) out.push({ role: "user", content: text });
    } else if (message.role === "assistant") {
      if (text) out.push({ role: "assistant", content: text });
    }
  }
  return { system: system.length > 0 ? system.join("\n\n") : undefined, messages: out };
}

export interface Reply {
  model: string;
  content: string;
  /** Tool calls the service adds, by function name (`end_call`). */
  toolCalls: string[];
  /** Tokens the model reported for the turn; zeros when it reports none or did not run. */
  usage: { input: number; output: number };
}

interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

function wireToolCalls(names: readonly string[]): WireToolCall[] {
  return names.map((name) => ({ id: `call_${randomUUID().replace(/-/g, "")}`, type: "function", function: { name, arguments: "{}" } }));
}

/** `stream: false`: one `chat.completion` object. */
export function completionJson(reply: Reply): string {
  const toolCalls = wireToolCalls(reply.toolCalls);
  return JSON.stringify({
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: reply.model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: reply.content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
        finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop",
        logprobs: null,
      },
    ],
    usage: {
      prompt_tokens: reply.usage.input,
      completion_tokens: reply.usage.output,
      total_tokens: reply.usage.input + reply.usage.output,
    },
  });
}

/**
 * `stream: true`: the events, in order. One chunk with the whole gated text,
 * a chunk per tool call, a chunk with the finish reason, then `[DONE]`.
 */
export function completionEvents(reply: Reply): string[] {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta: Record<string, unknown>, finish: string | null) =>
    JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model: reply.model,
      choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }],
    });
  const toolCalls = wireToolCalls(reply.toolCalls);
  const events = [chunk({ role: "assistant", content: reply.content }, null)];
  toolCalls.forEach((call, index) => events.push(chunk({ tool_calls: [{ index, ...call }] }, null)));
  events.push(chunk({}, toolCalls.length > 0 ? "tool_calls" : "stop"));
  return [...events.map((event) => `data: ${event}\n\n`), "data: [DONE]\n\n"];
}
