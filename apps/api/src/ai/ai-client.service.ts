import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import OpenAI from "openai";
import { LimitsService } from "../entitlements/limits.service";
import { PrismaService } from "../prisma/prisma.service";
import { decryptSecret } from "../settings/encryption.util";
import * as dns from "dns";
import * as https from "https";
import * as net from "net";
import { hostIsPublic, isBlockedAddress } from "../marketing/url-fetch";
import { aiDefaultHeaders, parseExtraHeaders } from "./ai-headers";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** A function the model may call. `parameters` is a JSON Schema object. */
export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolCall { id: string; name: string; arguments: string }

/** A conversation that includes tool calls: the assistant asks, a `tool` message answers. */
export type ToolChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; toolCalls?: ToolCall[] }
  | { role: "tool"; toolCallId: string; content: string };

/** Where a workspace's AI calls go. `server` = the operator's `.env`; `workspace` = the key saved in Settings. */
export type AiSource = "workspace" | "server" | "none";

export interface AiSettings {
  source: AiSource;
  apiKey: string;
  baseURL?: string;
  chatModel: string;
  embeddingModel: string;
  reasoningEffort?: string;
  /** Set when a key exists but required settings are blank: AI stays off for this business instead of guessing. */
  missing?: RequiredAiField[];
}

export interface ServerAiDefaults {
  apiKey?: string;
  baseURL?: string;
  chatModel: string;
  embeddingModel: string;
  reasoningEffort?: string;
}

/** What a saved `openai` integration looks like once decrypted. Every field is optional on purpose. */
export interface StoredAiConfig {
  apiKey?: string;
  model?: string;
  embeddingModel?: string;
  baseURL?: string;
}

/** The settings that must always be written down by the operator or the owner. Prospex ships no default for any of them. */
export const REQUIRED_AI_FIELDS = ["baseURL", "chatModel", "embeddingModel"] as const;
export type RequiredAiField = (typeof REQUIRED_AI_FIELDS)[number];

/** Which of the required settings are blank. Pure, used at boot, when saving and when resolving a workspace. */
export function missingAiFields(c: { baseURL?: string; chatModel?: string; embeddingModel?: string }): RequiredAiField[] {
  return REQUIRED_AI_FIELDS.filter((k) => !c[k]?.trim());
}

/**
 * Decides which provider a workspace uses. Pure, so the rules are unit tested.
 *
 * - A workspace key wins over the server key, and brings its own base URL, models and nothing else from the server:
 *   a customer's key must never be sent to the operator's private endpoint, and a server model name such as a local
 *   Ollama tag would be meaningless to the customer's provider.
 * - There are no built-in defaults: a key without base URL, chat model and embedding model turns AI off (`missing`
 *   lists what is blank) rather than silently calling some provider with some model.
 * - With no workspace key the server `.env` applies. With neither, AI is off.
 */
export function pickAiSettings(stored: StoredAiConfig | null, integrationEnabled: boolean, server: ServerAiDefaults): AiSettings {
  const key = stored?.apiKey?.trim();
  if (integrationEnabled && key) {
    const own = { baseURL: stored?.baseURL?.trim() || undefined, chatModel: stored?.model?.trim() ?? "", embeddingModel: stored?.embeddingModel?.trim() ?? "" };
    const missing = missingAiFields(own);
    if (missing.length) return { source: "none", apiKey: "", ...own, missing };
    return { source: "workspace", apiKey: key, ...own };
  }
  if (server.apiKey) {
    const missing = missingAiFields(server);
    if (missing.length) return { source: "none", apiKey: "", baseURL: server.baseURL, chatModel: server.chatModel, embeddingModel: server.embeddingModel, missing };
    return {
      source: "server",
      apiKey: server.apiKey,
      baseURL: server.baseURL || undefined,
      chatModel: server.chatModel,
      embeddingModel: server.embeddingModel,
      reasoningEffort: server.reasoningEffort,
    };
  }
  return { source: "none", apiKey: "", chatModel: server.chatModel, embeddingModel: server.embeddingModel };
}

/**
 * A workspace's base URL is typed by a user. On a shared (hosted) server it must point at a public address, otherwise
 * the server could be made to call its own network. A self-hosted install may use localhost (Ollama), which is
 * the whole point of running it yourself.
 */
export async function assertAllowedBaseUrl(raw: string, opts: { allowPrivate: boolean }): Promise<void> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("The base URL is not a valid address.");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("The base URL must start with http:// or https://.");
  if (u.username || u.password) throw new Error("Do not put credentials in the base URL.");
  if (opts.allowPrivate) return;
  if (u.protocol !== "https:") throw new Error("On this server the base URL must use https://.");
  if (!(await hostIsPublic(u.hostname))) throw new Error("On this server the base URL must be a public address.");
}

/**
 * `dns.lookup` replacement for connections to a user-supplied host: it refuses private, loopback and link-local
 * addresses at connect time. Checking the name once and connecting later would let a name that changes its answer
 * (DNS rebinding) or a redirect reach the internal network; this runs for every connection, redirects included.
 */
export function publicOnlyLookup(hostname: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void): void {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as dns.LookupAddress[];
    const bad = list.find((a) => isBlockedAddress(a.address));
    if (!list.length || bad) {
      const e: NodeJS.ErrnoException = new Error("The AI base URL resolves to a private address, which is not allowed on this server.");
      e.code = "EBLOCKED";
      return callback(e, "", 0);
    }
    if (options.all) return callback(null, list);
    callback(null, list[0].address, list[0].family);
  });
}

/**
 * HTTPS agent for workspace-supplied endpoints. `publicOnlyLookup` covers names, but Node never calls `lookup` for an
 * IP literal (a redirect to https://10.0.0.5/ would skip it), so this also refuses blocked literals before connecting
 * and destroys any socket whose remote address turns out to be blocked, before a byte is sent.
 */
export class PublicOnlyAgent extends https.Agent {
  constructor() {
    super({ lookup: publicOnlyLookup as never, keepAlive: false });
  }

  createConnection(options: never, callback?: never): never {
    const o = options as { host?: string; hostname?: string };
    const host = (o.host ?? o.hostname ?? "").replace(/^\[|\]$/g, "");
    const blocked = () => Object.assign(new Error("The AI base URL points at a private address, which is not allowed on this server."), { code: "EBLOCKED" });
    if (host && net.isIP(host) && isBlockedAddress(host)) throw blocked();
    const socket = (super.createConnection as (o: unknown, c?: unknown) => net.Socket)(options, callback);
    socket.on("connect", () => {
      if (socket.remoteAddress && isBlockedAddress(socket.remoteAddress)) socket.destroy(blocked());
    });
    return socket as never;
  }
}

/** A chat and embeddings client bound to one workspace's settings. Retries transient failures (429 and 5xx). */
export interface AiUsage {
  kind: "ai_chat" | "ai_embed";
  model: string;
  source: AiSource;
  promptTokens: number | null;
  completionTokens: number | null;
  latencyMs: number;
}

export class WorkspaceAi {
  private readonly logger = new Logger("WorkspaceAi");
  private readonly client: OpenAI | null;

  /**
   * `publicOnly` is set for workspace-supplied endpoints on a shared server: connections go through
   * `publicOnlyLookup`. The server's own endpoint is the operator's choice and is left alone. `defaultHeaders` carries
   * the user agent and the provider's session header (see `ai-headers.ts`).
   */
  constructor(
    readonly settings: AiSettings,
    private readonly opts: { publicOnly?: boolean; embedBatchSize?: number; onUsage?: (u: AiUsage) => void; defaultHeaders?: Record<string, string> } = {},
  ) {
    this.client = settings.apiKey
      ? new OpenAI({
          apiKey: settings.apiKey,
          baseURL: settings.baseURL,
          ...(opts.defaultHeaders && Object.keys(opts.defaultHeaders).length ? { defaultHeaders: opts.defaultHeaders } : {}),
          ...(opts.publicOnly && settings.baseURL ? { httpAgent: new PublicOnlyAgent() } : {}),
        })
      : null;
  }

  get enabled(): boolean {
    return this.client !== null;
  }
  get source(): AiSource {
    return this.settings.source;
  }
  get chatModel(): string {
    return this.settings.chatModel;
  }
  get embeddingModel(): string {
    return this.settings.embeddingModel;
  }

  async chat(messages: ChatMessage[], opts: { temperature?: number; json?: boolean } = {}): Promise<string> {
    const client = this.requireClient();
    const t0 = Date.now();
    const res = await this.withRetry(() =>
      client.chat.completions.create({
        model: this.settings.chatModel,
        messages,
        temperature: opts.temperature ?? 0.7,
        ...(opts.json ? { response_format: { type: "json_object" as const } } : {}),
        ...(this.settings.reasoningEffort ? ({ reasoning_effort: this.settings.reasoningEffort } as object) : {}),
      }),
    );
    this.report({ kind: "ai_chat", model: this.settings.chatModel, promptTokens: res.usage?.prompt_tokens ?? null, completionTokens: res.usage?.completion_tokens ?? null, latencyMs: Date.now() - t0 });
    return this.firstChoice(res)?.message?.content ?? "";
  }

  /** Some providers answer an overload, a rate limit or a timeout with a body that has no `choices`; say so instead of "reading '0' of undefined". */
  private firstChoice<T extends { choices?: { message?: unknown }[] | null }>(res: T): NonNullable<T["choices"]>[number] | undefined {
    if (!Array.isArray(res.choices) || res.choices.length === 0) {
      const detail = (res as { error?: { message?: string } }).error?.message;
      throw new Error(`The AI provider returned no answer${detail ? `: ${String(detail).slice(0, 160)}` : " (it may be overloaded or the request timed out)"}`);
    }
    return res.choices[0];
  }

  /**
   * One step of a tool-calling conversation. Returns the assistant's text and the calls it wants made.
   * Works with any OpenAI-compatible provider that supports `tools`; one that does not throws, and the caller falls back.
   */
  async chatWithTools(messages: ToolChatMessage[], tools: ToolDef[], opts: { temperature?: number } = {}): Promise<{ content: string; toolCalls: ToolCall[] }> {
    const client = this.requireClient();
    const t0 = Date.now();
    const wire = messages.map((m) => {
      if (m.role === "tool") return { role: "tool" as const, tool_call_id: m.toolCallId, content: m.content };
      if (m.role === "assistant") {
        return {
          role: "assistant" as const,
          content: m.content,
          ...(m.toolCalls?.length ? { tool_calls: m.toolCalls.map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.arguments } })) } : {}),
        };
      }
      return { role: m.role, content: m.content };
    });
    const res = await this.withRetry(() =>
      client.chat.completions.create({
        model: this.settings.chatModel,
        messages: wire,
        tools: tools.map((t) => ({ type: "function" as const, function: { name: t.name, description: t.description, parameters: t.parameters } })),
        tool_choice: "auto",
        temperature: opts.temperature ?? 0.7,
        ...(this.settings.reasoningEffort ? ({ reasoning_effort: this.settings.reasoningEffort } as object) : {}),
      }),
    );
    this.report({ kind: "ai_chat", model: this.settings.chatModel, promptTokens: res.usage?.prompt_tokens ?? null, completionTokens: res.usage?.completion_tokens ?? null, latencyMs: Date.now() - t0 });
    const msg = this.firstChoice(res)?.message;
    const calls = (msg?.tool_calls ?? []).flatMap((c) => (c.type === "function" ? [{ id: c.id, name: c.function.name, arguments: c.function.arguments }] : []));
    return { content: msg?.content ?? "", toolCalls: calls };
  }

  /**
   * Embeds texts in batches; returns one vector per input, in order. A slow provider (a local Ollama model behind a
   * gateway) can time out on a big batch, and retrying the same batch fails the same way, so a batch that keeps
   * failing with a server error is split in half and each half is tried again.
   */
  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const client = this.requireClient();
    const size = Math.max(1, this.opts.embedBatchSize ?? 16);
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += size) out.push(...(await this.embedBatch(client, texts.slice(i, i + size))));
    return out;
  }

  private async embedBatch(client: OpenAI, batch: string[]): Promise<number[][]> {
    const t0 = Date.now();
    let res;
    try {
      res = await this.withRetry(() => client.embeddings.create({ model: this.settings.embeddingModel, input: batch }), batch.length > 1 ? 1 : 3);
    } catch (err) {
      const status = (err as { status?: number }).status;
      if (batch.length > 1 && status !== undefined && status >= 500) {
        this.logger.warn(`Embedding batch of ${batch.length} failed with ${status}; splitting it in half`);
        const mid = Math.ceil(batch.length / 2);
        return [...(await this.embedBatch(client, batch.slice(0, mid))), ...(await this.embedBatch(client, batch.slice(mid)))];
      }
      throw err;
    }
    this.report({ kind: "ai_embed", model: this.settings.embeddingModel, promptTokens: res.usage?.prompt_tokens ?? null, completionTokens: null, latencyMs: Date.now() - t0 });
    if (res.data.length !== batch.length) throw new Error(`Embedding provider returned ${res.data.length} vectors for ${batch.length} inputs`);
    return res.data.sort((a, b) => a.index - b.index).map((d) => d.embedding);
  }

  private report(u: Omit<AiUsage, "source">): void {
    try {
      this.opts.onUsage?.({ ...u, source: this.settings.source });
    } catch {
      /* ignore */
    }
  }

  private requireClient(): OpenAI {
    if (!this.client) throw new Error("AI provider is not configured. Add a key in Settings, or set OPENAI_API_KEY on the server (any value works for Ollama).");
    return this.client;
  }

  private async withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      try {
        return await fn();
      } catch (err) {
        last = err;
        const status = (err as { status?: number }).status;
        if (status !== 429 && !(status && status >= 500)) throw err;
        const wait = 1000 * 2 ** i;
        this.logger.warn(`AI provider returned ${status}, retrying in ${wait}ms`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
    throw last;
  }
}

const CACHE_MS = 30_000;

/**
 * Hands out the AI client for a workspace. Every AI feature calls `forWorkspace(workspaceId)` instead of holding
 * one global client, so each business can use its own key, model and endpoint, and fall back to the server's.
 */
@Injectable()
export class AiClientService {
  private readonly logger = new Logger(AiClientService.name);
  private readonly cache = new Map<string, { at: number; ai: WorkspaceAi }>();
  private readonly server: ServerAiDefaults;
  private readonly allowPrivateBaseUrl: boolean;
  /** `OPENAI_EXTRA_HEADERS`: parsed once at boot, validated by `aiEnvProblems`. */
  private readonly extraHeaders: Record<string, string>;

  constructor(private readonly config: ConfigService, private readonly prisma: PrismaService, private readonly limits: LimitsService) {
    this.server = {
      apiKey: config.get<string>("OPENAI_API_KEY") || undefined,
      baseURL: config.get<string>("OPENAI_BASE_URL") || undefined,
      chatModel: config.get<string>("OPENAI_MODEL") || "",
      embeddingModel: config.get<string>("EMBEDDING_MODEL") || "",
      reasoningEffort: config.get<string>("OPENAI_REASONING_EFFORT") || undefined,
    };
    this.allowPrivateBaseUrl = config.get<string>("EDITION") !== "hosted" || config.get<string>("AI_ALLOW_PRIVATE_BASE_URL") === "true";
    this.extraHeaders = parseExtraHeaders(config.get<string>("OPENAI_EXTRA_HEADERS"));
  }

  /** True when this server has its own key, whatever any workspace does. */
  get serverEnabled(): boolean {
    return !!this.server.apiKey;
  }

  get allowPrivate(): boolean {
    return this.allowPrivateBaseUrl;
  }

  async forWorkspace(workspaceId: string): Promise<WorkspaceAi> {
    const hit = this.cache.get(workspaceId);
    const cached = hit && Date.now() - hit.at < CACHE_MS ? hit.ai : null;
    const ai = cached ?? (await this.build(workspaceId));
    // Spending the platform's own key needs an active plan; a workspace's own key is its owner's cost.
    if (ai.source === "server") await this.limits.assertActive(workspaceId);
    return ai;
  }

  private async build(workspaceId: string): Promise<WorkspaceAi> {
    const settings = await this.resolve(workspaceId);
    const ai = new WorkspaceAi(settings, {
      publicOnly: settings.source === "workspace" && !this.allowPrivateBaseUrl,
      embedBatchSize: Number(this.config.get("EMBEDDING_BATCH_SIZE")) || 16,
      defaultHeaders: aiDefaultHeaders({ baseURL: settings.baseURL, workspaceId, extra: this.extraHeaders }),
      onUsage: (u) => void this.logUsage(workspaceId, u),
    });
    this.cache.set(workspaceId, { at: Date.now(), ai });
    return ai;
  }

  private async logUsage(workspaceId: string, u: AiUsage): Promise<void> {
    try {
      await this.prisma.usageEvent.create({ data: { workspaceId, kind: u.kind, model: u.model, source: u.source, promptTokens: u.promptTokens, completionTokens: u.completionTokens, latencyMs: u.latencyMs } });
    } catch (e) {
      this.logger.debug(`usage event not saved: ${(e as Error).message}`);
    }
  }

  /** Call after the workspace's AI settings change so the next request sees them. */
  invalidate(workspaceId: string): void {
    this.cache.delete(workspaceId);
  }

  private async resolve(workspaceId: string): Promise<AiSettings> {
    const row = await this.prisma.integration.findFirst({ where: { workspaceId, type: "openai" } });
    let stored: StoredAiConfig | null = null;
    if (row) {
      const raw = (row.config ?? {}) as Record<string, string>;
      try {
        stored = {
          apiKey: raw.apiKey ? decryptSecret(raw.apiKey, this.config.get<string>("ENCRYPTION_KEY")!) : undefined,
          model: raw.model,
          embeddingModel: raw.embeddingModel,
          baseURL: raw.baseURL,
        };
      } catch (e) {
        // A key that cannot be decrypted (ENCRYPTION_KEY changed) is treated as absent, loudly.
        this.logger.warn(`Workspace ${workspaceId}: saved AI key could not be decrypted (${(e as Error).message}); using the server key if any`);
      }
    }
    const picked = pickAiSettings(stored, row?.enabled ?? false, this.server);
    if (picked.missing?.length) this.logger.warn(`Workspace ${workspaceId}: AI is off because these settings are blank: ${picked.missing.join(", ")}. Fill them in Settings → AI.`);
    if (picked.source === "workspace" && picked.baseURL) {
      try {
        await assertAllowedBaseUrl(picked.baseURL, { allowPrivate: this.allowPrivateBaseUrl });
      } catch (e) {
        this.logger.warn(`Workspace ${workspaceId}: ${(e as Error).message} The workspace key is ignored.`);
        return pickAiSettings(null, false, this.server);
      }
    }
    return picked;
  }
}
