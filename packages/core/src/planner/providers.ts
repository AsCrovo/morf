import { z } from 'zod';

import type { ProviderConfig, ProviderKind } from '../schema/index.js';
import { ProviderConfigSchema } from '../schema/index.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface GenerateStructuredRequest<T> {
  messages: ChatMessage[];
  schema: z.ZodType<T>;
  schemaName?: string;
  schemaDescription?: string;
  temperature?: number;
  timeoutMs?: number;
}

export interface LLMClient {
  generateStructured<T>(request: GenerateStructuredRequest<T>): Promise<T>;
}

export interface ProviderRuntimeOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
}

function zodToJsonSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  try {
    // Zod v3 exposes a JSON schema helper on the instance; keep this optional
    // so the client works with any compatible zod build.
    const maybe = schema as unknown as { toJSONSchema?: () => Record<string, unknown> };
    if (typeof maybe.toJSONSchema === 'function') {
      return maybe.toJSONSchema();
    }
  } catch {
    // fall through
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return { type: 'object' };
  } catch {
    return { type: 'object' };
  }
}

const STRUCTURED_INSTRUCTION =
  'Respond with a single JSON object only. Do not wrap it in prose or code fences.';

function collectText(messages: ChatMessage[]): { system: string; user: string } {
  const system: string[] = [];
  const userParts: string[] = [];
  for (const message of messages) {
    if (message.role === 'system') system.push(message.content);
    else userParts.push(message.content);
  }
  return { system: system.join('\n\n'), user: userParts.join('\n\n') };
}

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; text: string; json: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON error body
    }
    return { ok: response.ok, status: response.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function extractSchemaError(result: { status: number; text: string }): string {
  const lower = result.text.toLowerCase();
  if (
    lower.includes('response_format') ||
    lower.includes('json_schema') ||
    lower.includes('schema') ||
    lower.includes('unsupported') ||
    lower.includes('invalid') ||
    result.status === 400 ||
    result.status === 422
  ) {
    return result.text.slice(0, 600);
  }
  return `${result.status}: ${result.text.slice(0, 600)}`;
}

export class OpenAiCompatibleProvider implements LLMClient {
  readonly config: ProviderConfig;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ProviderConfig, options: ProviderRuntimeOptions = {}) {
    this.config = ProviderConfigSchema.parse(config);
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(body: Record<string, unknown>, timeoutMs: number): Promise<{ ok: boolean; status: number; text: string; json: unknown }> {
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = {};
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    return postJson(this.fetchImpl, `${base}/chat/completions`, headers, body, timeoutMs);
  }

  private parseCompletion(json: unknown): string {
    const parsed = json as {
      choices?: Array<{ message?: { content?: unknown }; text?: unknown }>;
    };
    const content = parsed?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => (typeof part === 'object' && part !== null && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''))
        .join('');
    }
    const legacyText = parsed?.choices?.[0]?.text;
    if (typeof legacyText === 'string') return legacyText;
    throw new Error('OpenAI-compatible provider returned no message content.');
  }

  async generateStructured<T>(request: GenerateStructuredRequest<T>): Promise<T> {
    const timeoutMs = request.timeoutMs ?? this.config.timeoutMs ?? 60_000;
    const schemaJson = zodToJsonSchema(request.schema);
    const messages = [
      { role: 'system' as const, content: `${STRUCTURED_INSTRUCTION}\n\n${collectText(request.messages).system}`.trim() },
      ...request.messages.filter((message) => message.role !== 'system'),
    ];

    const baseBody: Record<string, unknown> = {
      model: this.config.model,
      messages,
      temperature: request.temperature ?? this.config.temperature ?? 0.2,
    };

    const structuredBody = {
      ...baseBody,
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: request.schemaName ?? 'morf_response',
          description: request.schemaDescription ?? 'Structured response for Morf.',
          schema: schemaJson,
          strict: true,
        },
      },
    };

    let result = await this.request(structuredBody, timeoutMs);
    if (!result.ok) {
      const schemaError = extractSchemaError(result);
      // Automatic fallback to json_object mode when the endpoint rejects json_schema.
      const fallbackBody = {
        ...baseBody,
        response_format: { type: 'json_object' },
      };
      const fallback = await this.request(fallbackBody, timeoutMs);
      if (!fallback.ok) {
        throw new Error(
          `OpenAI-compatible request failed (${result.status}: ${schemaError}); json_object fallback also failed (${fallback.status}: ${fallback.text.slice(0, 400)}).`,
        );
      }
      result = fallback;
    }

    const text = this.parseCompletion(result.json);
    return parseStructuredText(request.schema, text);
  }
}

export class OllamaProvider implements LLMClient {
  readonly config: ProviderConfig;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ProviderConfig, options: ProviderRuntimeOptions = {}) {
    this.config = ProviderConfigSchema.parse({
      ...config,
      kind: config.kind ?? 'ollama',
    });
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private baseUrl(): string {
    return (this.config.baseUrl || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  }

  async listModels(timeoutMs = 10_000): Promise<string[]> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl()}/api/tags`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Ollama /api/tags failed with ${response.status}.`);
      }
      const json = (await response.json()) as { models?: Array<{ name?: string; model?: string }> };
      return (json.models ?? [])
        .map((model) => model.name ?? model.model ?? '')
        .filter((name) => name.length > 0);
    } finally {
      clearTimeout(timer);
    }
  }

  async generateStructured<T>(request: GenerateStructuredRequest<T>): Promise<T> {
    const timeoutMs = request.timeoutMs ?? this.config.timeoutMs ?? 120_000;
    const { system, user } = collectText(request.messages);
    const schemaJson = zodToJsonSchema(request.schema);
    const response = await postJson(
      this.fetchImpl,
      `${this.baseUrl()}/api/chat`,
      this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {},
      {
        model: this.config.model,
        stream: false,
        format: 'json',
        options: {
          temperature: request.temperature ?? this.config.temperature ?? 0.2,
        },
        messages: [
          {
            role: 'system',
            content: `${STRUCTURED_INSTRUCTION}\nSchema: ${JSON.stringify(schemaJson)}\n\n${system}`.trim(),
          },
          { role: 'user', content: user },
        ],
      },
      timeoutMs,
    );
    if (!response.ok) {
      throw new Error(`Ollama request failed (${response.status}): ${response.text.slice(0, 600)}`);
    }
    const parsed = response.json as { message?: { content?: unknown } };
    const content = parsed?.message?.content;
    if (typeof content !== 'string') {
      throw new Error('Ollama provider returned no message content.');
    }
    return parseStructuredText(request.schema, content);
  }
}

export class AnthropicProvider implements LLMClient {
  readonly config: ProviderConfig;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ProviderConfig, options: ProviderRuntimeOptions = {}) {
    this.config = ProviderConfigSchema.parse(config);
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async generateStructured<T>(request: GenerateStructuredRequest<T>): Promise<T> {
    const timeoutMs = request.timeoutMs ?? this.config.timeoutMs ?? 60_000;
    const { system, user } = collectText(request.messages);
    const base = (this.config.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '');
    const headers: Record<string, string> = {
      'anthropic-version': '2023-06-01',
    };
    if (this.apiKey) headers['x-api-key'] = this.apiKey;

    const response = await postJson(
      this.fetchImpl,
      `${base}/v1/messages`,
      headers,
      {
        model: this.config.model,
        max_tokens: 8192,
        temperature: request.temperature ?? this.config.temperature ?? 0.2,
        system: `${STRUCTURED_INSTRUCTION}\n\n${system}`.trim(),
        messages: [{ role: 'user', content: user }],
      },
      timeoutMs,
    );
    if (!response.ok) {
      throw new Error(`Anthropic request failed (${response.status}): ${response.text.slice(0, 600)}`);
    }
    const parsed = response.json as { content?: Array<{ type?: string; text?: string }> };
    const text = (parsed.content ?? [])
      .filter((block) => block.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text as string)
      .join('\n');
    if (text.length === 0) {
      throw new Error('Anthropic provider returned no text content.');
    }
    return parseStructuredText(request.schema, text);
  }
}

export class GeminiProvider implements LLMClient {
  readonly config: ProviderConfig;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ProviderConfig, options: ProviderRuntimeOptions = {}) {
    this.config = ProviderConfigSchema.parse(config);
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async generateStructured<T>(request: GenerateStructuredRequest<T>): Promise<T> {
    const timeoutMs = request.timeoutMs ?? this.config.timeoutMs ?? 60_000;
    const { system, user } = collectText(request.messages);
    const base = (this.config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
    const model = this.config.model.replace(/^models\//, '');
    const url = `${base}/models/${model}:generateContent${this.apiKey ? `?key=${encodeURIComponent(this.apiKey)}` : ''}`;
    const response = await postJson(
      this.fetchImpl,
      url,
      {},
      {
        systemInstruction: {
          parts: [{ text: `${STRUCTURED_INSTRUCTION}\n\n${system}`.trim() }],
        },
        contents: [
          {
            role: 'user',
            parts: [{ text: user }],
          },
        ],
        generationConfig: {
          temperature: request.temperature ?? this.config.temperature ?? 0.2,
          responseMimeType: 'application/json',
        },
      },
      timeoutMs,
    );
    if (!response.ok) {
      throw new Error(`Gemini request failed (${response.status}): ${response.text.slice(0, 600)}`);
    }
    const parsed = response.json as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = (parsed.candidates?.[0]?.content?.parts ?? [])
      .map((part) => part.text ?? '')
      .join('');
    if (text.length === 0) {
      throw new Error('Gemini provider returned no text content.');
    }
    return parseStructuredText(request.schema, text);
  }
}

function parseStructuredText<T>(schema: z.ZodType<T>, text: string): T {
  const cleaned = stripCodeFences(text);
  let json: unknown;
  try {
    json = JSON.parse(cleaned);
  } catch (error) {
    throw new Error(`Provider returned invalid JSON: ${(error as Error).message}`);
  }
  return schema.parse(json);
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fenced?.[1] !== undefined) return fenced[1].trim();
  return trimmed;
}

export function createProvider(
  kind: ProviderKind,
  config: ProviderConfig,
  options: ProviderRuntimeOptions = {},
): LLMClient {
  switch (kind) {
    case 'openai-compatible':
      return new OpenAiCompatibleProvider(config, options);
    case 'ollama':
      return new OllamaProvider(config, options);
    case 'anthropic':
      return new AnthropicProvider(config, options);
    case 'gemini':
      return new GeminiProvider(config, options);
    default:
      throw new Error(`Unsupported provider kind: ${String(kind)}`);
  }
}
