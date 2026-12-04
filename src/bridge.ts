// HAL-ID: #HAL-20260910-2124-NH-D0
// Description: Localhost bridge — Anthropic Messages API in; GPT models out to the Codex backend (OpenAI Responses) with the Codex CLI's stored login, Claude models forwarded unchanged to Anthropic with claude's own login. Zero dependencies.
import { timingSafeEqual } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	AWS_REGION_RE,
	type BedrockOptions,
	BedrockRoutes,
	BedrockTally,
	BedrockToken,
	isWrongRoute,
	mintWithAwsGenerator,
	refusedParam,
} from "./bedrock";
import { ChatToAnthropic, toChatRequest } from "./chat";
import { SseDecoder } from "./sse";
import {
	type AnthropicEvent,
	aggregate,
	estimateTokens,
	InvalidRequestError,
	mapModel,
	ResponsesToAnthropic,
	toResponsesRequest,
	UpstreamError,
} from "./translate";
import {
	type CodexUsage,
	formatUsage,
	parseCodexUsage,
	usageThreshold,
	writeSnapshot,
} from "./usage";

export const VERSION = "0.1.0";

export interface BridgeConfig {
	host: string;
	port: number;
	/** Per-session shared secret: `x-ccb-token` header (passthrough mode) or `Authorization: Bearer` (token mode). */
	localToken: string;
	/** Base URL of the Codex backend (`…/backend-api/codex`). Override only for tests. */
	upstream: string;
	/** Where claude-* requests go when the session carries its own Claude login (default api.anthropic.com). */
	anthropicUpstream?: string;
	/** Send Claude Haiku ids to Anthropic too (hal-any, which also pins ANTHROPIC_DEFAULT_HAIKU_MODEL to Claude Haiku). */
	claudeHaiku?: boolean;
	/**
	 * Refuse a Claude model when no Claude login reached the bridge, instead of answering it with the GPT model
	 * (hal-any: the screen says Opus, so a silent GPT stand-in would be wrong and would spend the ChatGPT week).
	 */
	requireClaudeLogin?: boolean;
	/** Directory holding Codex CLI's `auth.json`. */
	codexHome: string;
	model: string;
	smallModel: string;
	debug: boolean;
	/** Warning/debug sink — never receives bodies, headers or tokens. */
	log: (line: string) => void;
	maxBodyBytes: number;
	maxLineBytes: number;
	/** Cap on a non-streaming reply (`stream` false or omitted) assembled in memory. */
	maxAggregateBytes?: number;
	/** If set, the latest usage reading is written here (JSON, numbers only) for other tools. */
	usageFile?: string;
	/** Reasoning effort override (low|medium|high|xhigh|max); default = model's own default via the mapper. */
	reasoningEffort?: string;
	/** Backend service tier; "priority" = the "Fast" tier (≈2× speed, more usage). */
	serviceTier?: string;
	/** Show the model's reasoning as thinking blocks (default off — keeps transcripts resumable on Claude). */
	emitThinking?: boolean;
	upstreamIdleMs?: number;
	/**
	 * Bedrock mode: every non-Claude-passthrough request goes to AWS Bedrock mantle as OpenAI Chat Completions,
	 * with a short-term Bedrock API key minted from the AWS CLI login. The Codex login is never read.
	 */
	bedrock?: BedrockOptions & { maxOutputTokens?: number };
	parentPid?: number;
	watchdogMs?: number;
}

const DEFAULT_UPSTREAM = "https://chatgpt.com/backend-api/codex";
const JSON_HEADERS = { "Content-Type": "application/json" };

function anthropicError(status: number, type: string, message: string): Response {
	// A 413 also closes the socket, so a keep-alive reuse can't stall on anything left unread.
	const headers = status === 413 ? { ...JSON_HEADERS, Connection: "close" } : JSON_HEADERS;
	return Response.json({ type: "error", error: { type, message } }, { status, headers });
}

function sse(ev: AnthropicEvent): string {
	return `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`;
}

function secretEquals(given: string, expected: string): boolean {
	const a = Buffer.from(given, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

function tokenMatches(header: string | null, expected: string): boolean {
	if (!header?.startsWith("Bearer ")) return false;
	return secretEquals(header.slice(7), expected);
}

/**
 * The caller is this session's claude: the local token arrives either as the bearer (token mode) or in
 * `x-ccb-token` (passthrough mode, where Authorization carries the session's own claude.ai login).
 */
function localAuthorized(req: Request, expected: string): boolean {
	const custom = req.headers.get("x-ccb-token");
	if (custom !== null) return secretEquals(custom, expected);
	return tokenMatches(req.headers.get("authorization"), expected);
}

/** True when the request carries a Claude credential of its own — anything but our local token. */
function hasClaudeLogin(req: Request, localToken: string): boolean {
	if (req.headers.get("x-api-key")) return true;
	const auth = req.headers.get("authorization");
	return !!auth?.startsWith("Bearer ") && !tokenMatches(auth, localToken);
}

interface CacheRoute {
	session: string;
	thread: string;
}

/** A Claude Code session/agent id fit to send upstream as a header: short, printable, no separators. */
function routeId(v: string | null): string | null {
	return v && /^[A-Za-z0-9._:-]{1,128}$/.test(v) ? v : null;
}

/**
 * Opus/Sonnet/Fable-class ids go to Anthropic. Haiku-class background calls stay on the cheap GPT tier
 * (hal-astra) unless `includeHaiku` (hal-any, where the session is Claude-first).
 */
function isClaudeModel(model: unknown, includeHaiku = false): boolean {
	const m = typeof model === "string" ? model : "";
	return /^claude/i.test(m) && (includeHaiku || !/haiku/i.test(m));
}

// Never forwarded: our own credential, and hop-by-hop / length headers the runtime recomputes.
const DROP_REQUEST = new Set([
	"host",
	"content-length",
	"connection",
	"x-ccb-token",
	"accept-encoding",
	"transfer-encoding",
]);
// Bun's fetch has already decoded the body, so encoding/length headers would now be wrong.
const DROP_RESPONSE = new Set([
	"content-encoding",
	"content-length",
	"transfer-encoding",
	"connection",
]);

interface CodexAuth {
	accessToken: string;
	accountId: string;
}

/** Five different failures used to collapse into "run: codex login"; each now says what is actually wrong. */
function readCodexAuth(codexHome: string): { auth: CodexAuth } | { error: string } {
	const path = join(codexHome, "auth.json");
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (err) {
		const code = (err as { code?: string }).code ?? "error";
		if (code === "ENOENT") return { error: "No Codex login found. Run: codex login" };
		return { error: `Cannot read ${path} (${code})` };
	}
	let raw: { tokens?: { access_token?: string; account_id?: string } };
	try {
		raw = JSON.parse(text);
	} catch {
		return {
			error: `${path} is not valid JSON (Codex CLI may be mid-write — retry, or run: codex login)`,
		};
	}
	const accessToken = raw?.tokens?.access_token;
	if (!accessToken)
		return {
			error: `${path} has no tokens.access_token — log in with ChatGPT (codex login), not an API key`,
		};
	return { auth: { accessToken, accountId: raw.tokens?.account_id ?? "" } };
}

function warnIfLoosePermissions(codexHome: string, log: (l: string) => void): void {
	const path = join(codexHome, "auth.json");
	try {
		const mode = statSync(path).mode & 0o777;
		if (mode !== 0o600) log(`warning: ${path} is not 0600 (mode ${mode.toString(8)})`);
	} catch (err) {
		const code = (err as { code?: string }).code ?? "error";
		if (code === "ENOENT") log(`warning: ${path} not found — run: codex login`);
		else log(`warning: cannot stat ${path} (${code})`);
	}
}

/** Pull a human-readable reason out of an upstream error body without ever relaying the token. */
async function upstreamReason(res: Response, secret: string): Promise<string> {
	let text = "";
	try {
		text = (await res.text()).slice(0, 64 * 1024);
	} catch {
		return "";
	}
	let message = "";
	try {
		const parsed = JSON.parse(text) as {
			error?: { message?: unknown };
			detail?: unknown;
		};
		if (typeof parsed?.error?.message === "string") message = parsed.error.message;
		else if (typeof parsed?.detail === "string") message = parsed.detail;
	} catch {
		message = "";
	}
	if (!message) return "";
	return message
		.replaceAll(secret, "<token>")
		.replace(/Bearer \S+/g, "Bearer <token>")
		.slice(0, 300);
}

/** Reads one chunk with an idle timeout; the timer is cleared as soon as data arrives. */
async function readIdle(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	ms: number,
): ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error("upstream idle timeout")), ms);
	});
	try {
		return await Promise.race([reader.read(), timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** What translateStream needs from a mapper: Responses (Codex) and Chat Completions (Bedrock) both fit. */
interface StreamMapper {
	push(raw: unknown): AnthropicEvent[];
	finish(reason?: string): AnthropicEvent[];
	readonly done: boolean;
	/** Called on `data: [DONE]` (Chat Completions' normal end). Responses mappers ignore [DONE]. */
	end?(): AnthropicEvent[];
}

export async function startBridge(cfg: BridgeConfig) {
	const upstreamIdleMs = cfg.upstreamIdleMs ?? 10 * 60 * 1000;
	const cacheKey = crypto.randomUUID();
	const anthropicUpstream = (cfg.anthropicUpstream ?? "https://api.anthropic.com").replace(
		/\/$/,
		"",
	);
	const warned = new Set<string>();
	const warnOnce = (msg: string) => {
		if (warned.has(msg)) return;
		warned.add(msg);
		cfg.log(`warning: ${msg}`);
	};
	const bedrock = cfg.bedrock
		? {
				opts: cfg.bedrock,
				base: (
					cfg.bedrock.baseUrl ?? `https://bedrock-mantle.${cfg.bedrock.region}.api.aws`
				).replace(/\/$/, ""),
				token: new BedrockToken(
					cfg.bedrock.mint ?? (() => mintWithAwsGenerator(cfg.bedrock?.region ?? "")),
				),
				routes: new BedrockRoutes(),
				tally: new BedrockTally(),
			}
		: null;
	// Fail at start-up, not on the first message: no AWS login → the launcher shows why.
	if (bedrock) await bedrock.token.get();
	else warnIfLoosePermissions(cfg.codexHome, cfg.log);

	// The backend reports subscription usage on every reply; keep the latest and warn once per threshold.
	let lastUsage: CodexUsage | null = null;
	const warnedAt = new Set<number>();
	const recordUsage = (headers: Headers) => {
		const usage = parseCodexUsage(headers);
		if (!usage) return;
		lastUsage = usage;
		if (cfg.usageFile) {
			try {
				writeSnapshot(cfg.usageFile, usage);
			} catch (err) {
				warnOnce(
					`could not write usage snapshot ${cfg.usageFile} (${(err as { code?: string }).code ?? "error"})`,
				);
			}
		}
		const threshold = usageThreshold(usage);
		if (threshold && !warnedAt.has(threshold)) {
			warnedAt.add(threshold);
			cfg.log(`warning: ${formatUsage(usage)}`);
		}
	};

	async function callUpstream(
		body: unknown,
		auth: CodexAuth,
		signal: AbortSignal,
		route: CacheRoute,
	): Promise<Response> {
		return fetch(`${cfg.upstream}/responses`, {
			method: "POST",
			signal,
			headers: {
				Authorization: `Bearer ${auth.accessToken}`,
				"ChatGPT-Account-ID": auth.accountId,
				"Content-Type": "application/json",
				Accept: "text/event-stream",
				originator: "claude-code-codex-bridge",
				// What Codex CLI sends: the backend pins a conversation's requests to the machine holding its
				// prompt cache by `session-id`. Without it, measured 2026-10-09: 0% cached on 3 of 4 identical
				// calls; with it, 99% from the second call. That gap was most of Astra's weekly burn.
				"session-id": route.session,
				"thread-id": route.thread,
				"User-Agent": `claude-code-codex-bridge/${VERSION} (${process.platform === "darwin" ? "macos" : process.platform}; ${process.arch})`,
			},
			body: JSON.stringify(body),
			redirect: "manual", // never re-send the Codex token to a redirect target (review H3)
		});
	}

	/** Pull the upstream SSE body through the decoder + mapper, yielding Anthropic events. Always terminates exactly once. */
	async function* translateStream(
		res: Response,
		abort: AbortController,
		mapper: StreamMapper = new ResponsesToAnthropic({
			warn: warnOnce,
			emitThinking: cfg.emitThinking,
		}),
	): AsyncGenerator<AnthropicEvent> {
		const decoder = new SseDecoder({ maxLineBytes: cfg.maxLineBytes });
		const reader = res.body?.getReader();
		if (!reader) {
			yield* mapper.finish("upstream returned no body");
			return;
		}
		try {
			for (;;) {
				const { value, done } = await readIdle(reader, upstreamIdleMs);
				if (done) break;
				for (const frame of decoder.push(value)) {
					if (frame.data === "[DONE]") {
						if (!mapper.end) continue;
						yield* mapper.end();
						return;
					}
					let parsed: unknown;
					try {
						parsed = JSON.parse(frame.data);
					} catch {
						// A malformed frame is skipped, not fatal — but it is the first sign of an upstream change.
						if (cfg.debug) cfg.log(`undecodable upstream frame (${frame.data.length} chars)`);
						continue;
					}
					if (cfg.debug)
						cfg.log(`upstream event ${String((parsed as { type?: string })?.type ?? "?")}`);
					for (const ev of mapper.push(parsed)) yield ev;
					if (mapper.done) return;
				}
			}
			const tail = decoder.end();
			yield* mapper.finish(
				tail.unterminated ? "upstream ended mid-event" : "upstream ended before completion",
			);
		} catch (err) {
			// SseTooLargeError is an Error too — both surface their own message.
			yield* mapper.finish(err instanceof Error ? err.message : "upstream stream error");
		} finally {
			abort.abort();
			try {
				reader.releaseLock();
			} catch {
				/* already released */
			}
		}
	}

	/**
	 * Forward a Claude-model request to Anthropic exactly as Claude Code sent it: same path and query,
	 * same body bytes (prompt cache and thinking signatures depend on it), every header except our token.
	 * The Claude login is Claude Code's own; the bridge never reads, stores or logs it.
	 */
	async function claudePassthrough(
		req: Request,
		text: string,
		server: { timeout(req: Request, s: number): void },
	): Promise<Response> {
		const url = new URL(req.url);
		const headers = new Headers();
		for (const [k, v] of req.headers) {
			if (DROP_REQUEST.has(k.toLowerCase())) continue;
			// The local lock never leaves the machine, under any header name (review 2026-10-09 H27: in token mode a
			// request can carry the lock as its bearer alongside an x-api-key).
			if (v.includes(cfg.localToken)) continue;
			headers.set(k, v);
		}
		let res: Response;
		try {
			res = await fetch(`${anthropicUpstream}${url.pathname}${url.search}`, {
				method: "POST",
				headers,
				body: text,
				signal: req.signal,
				// Never re-send credentials to wherever a redirect points (review H3; Claude Code's own gateway
				// discovery treats any redirect as failure for the same reason).
				redirect: "manual",
			});
		} catch (err) {
			const code = (err as { code?: string; name?: string }).code ?? (err as Error).name ?? "error";
			cfg.log(`anthropic unreachable: ${code}`);
			return anthropicError(502, "api_error", `Could not reach Anthropic (${code}).`);
		}
		if (res.status >= 300 && res.status < 400) {
			await res.body?.cancel().catch(() => undefined);
			cfg.log(`anthropic answered ${res.status} redirect — refused`);
			return anthropicError(
				502,
				"api_error",
				`Anthropic answered with a redirect (${res.status}); refused — credentials are never sent on.`,
			);
		}
		const out = new Headers();
		for (const [k, v] of res.headers) if (!DROP_RESPONSE.has(k.toLowerCase())) out.set(k, v);
		server.timeout(req, 0); // a streamed reply can be quiet between events
		return new Response(res.body, { status: res.status, headers: out });
	}

	/**
	 * The request body as text, or null when it exceeds maxBodyBytes. Drains an oversized upload before the
	 * caller refuses it: an early reply leaves the keep-alive socket half-read and the client's NEXT request
	 * stalls on it (measured). Bun's maxRequestBodySize (2× cap) bounds this read.
	 */
	async function readCapped(req: Request): Promise<string | null> {
		const len = Number(req.headers.get("content-length") ?? 0);
		if (len > cfg.maxBodyBytes) {
			await req.arrayBuffer().catch(() => undefined);
			return null;
		}
		const text = await req.text();
		return Buffer.byteLength(text, "utf8") > cfg.maxBodyBytes ? null : text;
	}

	const noClaudeLogin = () =>
		anthropicError(
			401,
			"authentication_error",
			"No Claude login reached the bridge, so this Claude model can't run on the Claude subscription. Run /login in Claude Code, or pick a GPT model.",
		);

	async function messages(
		req: Request,
		server: { timeout(req: Request, s: number): void },
	): Promise<Response> {
		const tooLarge = () =>
			anthropicError(
				413,
				"invalid_request_error",
				`request body exceeds ${cfg.maxBodyBytes} bytes`,
			);

		const text = await readCapped(req);
		if (text === null) return tooLarge();
		let body: Record<string, unknown>;
		try {
			body = JSON.parse(text);
		} catch {
			return anthropicError(400, "invalid_request_error", "body is not valid JSON");
		}
		if (!body || typeof body !== "object" || Array.isArray(body))
			return anthropicError(400, "invalid_request_error", "body must be a JSON object");

		// A Claude model picked in this session runs on the Claude subscription, not as a GPT stand-in.
		// Without a Claude login (token mode) the old mapping applies: Opus-class → the configured GPT model —
		// unless the session is Claude-first (requireClaudeLogin), where that would be a silent model swap.
		const modelId = typeof body.model === "string" ? body.model.slice(0, 80) : "?";
		// Bedrock mode has one upstream: nothing — Claude login included — is ever forwarded to Anthropic.
		if (bedrock) {
			if (cfg.debug) cfg.log(`route ${modelId} → bedrock`);
			return bedrockMessages(body, req, server);
		}
		if (isClaudeModel(body.model, cfg.claudeHaiku)) {
			if (hasClaudeLogin(req, cfg.localToken)) {
				if (cfg.debug) cfg.log(`route ${modelId} → anthropic`);
				return claudePassthrough(req, text, server);
			}
			if (cfg.requireClaudeLogin) return noClaudeLogin();
		}
		if (cfg.debug) cfg.log(`route ${modelId} → codex`);

		// One cache route per Claude Code conversation (as Codex does: subagents share the session's route
		// and key, each keeps its own thread). Falls back to the bridge's own key, which is stable per launch.
		const session = routeId(req.headers.get("x-claude-code-session-id")) ?? cacheKey;
		const route: CacheRoute = {
			session,
			thread: routeId(req.headers.get("x-claude-code-agent-id")) ?? session,
		};

		let upstreamBody: Record<string, unknown>;
		try {
			upstreamBody = toResponsesRequest(body, {
				model: cfg.model,
				smallModel: cfg.smallModel,
				cacheKey: route.session,
				warn: warnOnce,
				reasoningEffort: cfg.reasoningEffort,
				serviceTier: cfg.serviceTier,
			});
		} catch (err) {
			if (err instanceof InvalidRequestError)
				return anthropicError(400, "invalid_request_error", err.message);
			throw err;
		}

		let read = readCodexAuth(cfg.codexHome);
		if ("error" in read) return anthropicError(401, "authentication_error", read.error);
		let auth = read.auth;

		const abort = new AbortController();
		const reach = async (): Promise<Response> => {
			try {
				const r = await callUpstream(upstreamBody, auth, abort.signal, route);
				if (r.status >= 300 && r.status < 400) {
					await r.body?.cancel().catch(() => undefined);
					cfg.log(`codex backend answered ${r.status} redirect — refused`);
					throw new UpstreamError(
						`The Codex backend answered with a redirect (${r.status}); refused — credentials are never sent on.`,
					);
				}
				recordUsage(r.headers);
				return r;
			} catch (err) {
				if (err instanceof UpstreamError) throw err; // our own refusal (e.g. a redirect) — keep its reason
				// fetch itself failed: no network, DNS, TLS interception, backend down. Carries no token or body.
				const code =
					(err as { code?: string; name?: string }).code ?? (err as Error).name ?? "error";
				cfg.log(`upstream unreachable: ${code}`);
				throw new UpstreamError(
					`Could not reach the Codex backend (${code}). Check your network connection.`,
				);
			}
		};
		let res: Response;
		try {
			res = await reach();
			if (res.status === 401) {
				// Codex CLI may have rotated the token since we last read the file.
				read = readCodexAuth(cfg.codexHome);
				if ("auth" in read) {
					auth = read.auth;
					res = await reach();
				}
			}
		} catch (err) {
			return anthropicError(
				502,
				"api_error",
				err instanceof UpstreamError ? err.message : "upstream error",
			);
		}
		if (res.status === 401) {
			if (cfg.debug) cfg.log("upstream 401");
			return anthropicError(
				401,
				"authentication_error",
				"Codex login rejected or expired. Run: codex login",
			);
		}
		if (!res.ok) {
			if (cfg.debug) cfg.log(`upstream ${res.status}`);
			const reason = await upstreamReason(res, auth.accessToken);
			const suffix = reason ? `: ${reason}` : "";
			if (res.status === 429) {
				const when = lastUsage ? ` — ${formatUsage(lastUsage)}` : "";
				const r = anthropicError(
					429,
					"rate_limit_error",
					`ChatGPT subscription rate limit reached${suffix}${when}`,
				);
				const retry = res.headers.get("retry-after");
				if (retry) r.headers.set("retry-after", retry);
				return r;
			}
			return anthropicError(502, "api_error", `upstream returned HTTP ${res.status}${suffix}`);
		}

		return reply(body, req, server, res, abort);
	}

	/** Stream the translated reply, or (no `stream: true`) assemble it into one JSON message. */
	async function reply(
		body: Record<string, unknown>,
		req: Request,
		server: { timeout(req: Request, s: number): void },
		res: Response,
		abort: AbortController,
		mapper?: StreamMapper,
	): Promise<Response> {
		// The Messages API streams only when asked: an omitted `stream` means a single JSON reply.
		// Claude Code's /model validation sends no `stream` and reads `usage` straight off the body.
		if (body.stream !== true) {
			const cap = cfg.maxAggregateBytes ?? 16 * 1024 * 1024;
			const events: AnthropicEvent[] = [];
			let bytes = 0;
			try {
				for await (const ev of translateStream(res, abort, mapper)) {
					bytes += JSON.stringify(ev).length;
					if (bytes > cap) throw new UpstreamError(`non-streaming reply exceeds ${cap} bytes`);
					events.push(ev);
				}
				return Response.json(aggregate(events), { headers: JSON_HEADERS });
			} catch (err) {
				abort.abort();
				return anthropicError(
					502,
					"api_error",
					err instanceof UpstreamError ? err.message : "upstream error",
				);
			}
		}

		server.timeout(req, 0); // SSE can be quiet between events
		const stream = translateStream(res, abort, mapper);
		// Bun accepts an async generator as a streaming body; the DOM lib types don't know that yet.
		const sseBody = (async function* () {
			for await (const ev of stream) yield sse(ev);
		})() as unknown as BodyInit;
		return new Response(sseBody, {
			headers: {
				"Content-Type": "text/event-stream",
				"Cache-Control": "no-cache",
			},
		});
	}

	/**
	 * Bedrock mode: Anthropic Messages → OpenAI Chat Completions on bedrock-mantle. Only four headers leave:
	 * the minted Bedrock key, content type, accept and user agent. Nothing from Claude Code is relayed.
	 */
	async function bedrockMessages(
		body: Record<string, unknown>,
		req: Request,
		server: { timeout(req: Request, s: number): void },
	): Promise<Response> {
		if (!bedrock) throw new Error("bedrock not configured");
		// GPT-5.6/6 on Bedrock refuse function tools on Chat Completions ("use /v1/responses", live 2026-12-04), so
		// they go to mantle's Responses API through the same mapper the Codex path uses — with store:false.
		const target = mapModel(body.model, { model: cfg.model, smallModel: cfg.smallModel });
		const useResponses = /^openai\.gpt-(?!oss)/.test(target);
		let chatBody: Record<string, unknown>;
		try {
			chatBody = useResponses
				? toResponsesRequest(body, {
						model: cfg.model,
						smallModel: cfg.smallModel,
						cacheKey: routeId(req.headers.get("x-claude-code-session-id")) ?? cacheKey,
						warn: warnOnce,
						reasoningEffort: cfg.reasoningEffort,
						maxOutputTokens: bedrock.opts.maxOutputTokens,
					})
				: toChatRequest(body, {
						model: cfg.model,
						smallModel: cfg.smallModel,
						warn: warnOnce,
						maxOutputTokens: bedrock.opts.maxOutputTokens,
					});
		} catch (err) {
			if (err instanceof InvalidRequestError)
				return anthropicError(400, "invalid_request_error", err.message);
			throw err;
		}
		const model = String(chatBody.model);
		const abort = new AbortController();
		req.signal.addEventListener("abort", () => abort.abort(), { once: true });
		const call = async (prefix: string, token: string): Promise<Response> => {
			let r: Response;
			try {
				const path = useResponses ? "/openai/v1/responses" : `${prefix}/chat/completions`;
				r = await fetch(`${bedrock.base}${path}`, {
					method: "POST",
					signal: abort.signal,
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
						Accept: "text/event-stream",
						"User-Agent": `claude-code-codex-bridge/${VERSION} (bedrock)`,
					},
					body: JSON.stringify(bedrock.routes.shape(model, chatBody)),
					redirect: "manual", // never re-send the Bedrock key to a redirect target (review H3)
				});
			} catch (err) {
				// Claude Code cancelled the request (Esc, or a background call at exit) — not a network fault.
				if (abort.signal.aborted) throw new UpstreamError("request cancelled by the client");
				const code =
					(err as { code?: string; name?: string }).code ?? (err as Error).name ?? "error";
				cfg.log(`bedrock unreachable: ${code}`);
				throw new UpstreamError(
					`Could not reach AWS Bedrock (${code}). Check your network connection.`,
				);
			}
			if (r.status >= 300 && r.status < 400) {
				await r.body?.cancel().catch(() => undefined);
				cfg.log(`bedrock answered ${r.status} redirect — refused`);
				throw new UpstreamError(
					`AWS Bedrock answered with a redirect (${r.status}); refused — credentials are never sent on.`,
				);
			}
			return r;
		};
		let res: Response;
		let reason = "";
		try {
			let token = await bedrock.token.get();
			let prefix = bedrock.routes.prefix(model);
			res = await call(prefix, token);
			if (res.status === 401 || res.status === 403) {
				// The key may have expired (12 h) — mint once more and retry.
				reason = await upstreamReason(res, token);
				if (!/payment|subscri|marketplace|access ?denied.*model/i.test(reason)) {
					token = await bedrock.token.get(true);
					res = await call(prefix, token);
				}
			}
			if (res.status === 400 || res.status === 404) {
				reason = await upstreamReason(res, token);
				if (!useResponses && isWrongRoute(res.status, reason)) {
					prefix = bedrock.routes.other(model);
					res = await call(prefix, token);
					if (res.ok) bedrock.routes.learn(model, prefix);
				}
				// A parameter this model refuses (GPT on Bedrock: max_tokens → max_completion_tokens) — adjust and retry.
				for (let i = 0; i < 3 && res.status === 400; i++) {
					if (res.bodyUsed === false) reason = await upstreamReason(res, token);
					const param = refusedParam(reason);
					if (!param || !bedrock.routes.learnRefused(model, param)) break;
					res = await call(prefix, token);
				}
			}
			if (!res.ok && !res.bodyUsed) reason = await upstreamReason(res, token);
		} catch (err) {
			const msg = err instanceof Error ? err.message : "upstream error";
			return anthropicError(
				err instanceof UpstreamError ? 502 : 401,
				err instanceof UpstreamError ? "api_error" : "authentication_error",
				msg,
			);
		}
		if (!res.ok) {
			const suffix = reason ? `: ${reason}` : "";
			cfg.log(`bedrock ${model} HTTP ${res.status}${suffix}`);
			if (res.status === 429) {
				const r = anthropicError(
					429,
					"rate_limit_error",
					`AWS Bedrock throttled ${model}${suffix}`,
				);
				const retry = res.headers.get("retry-after");
				if (retry) r.headers.set("retry-after", retry);
				return r;
			}
			if (res.status === 401 || res.status === 403)
				return anthropicError(
					401,
					"authentication_error",
					`AWS Bedrock refused ${model} (HTTP ${res.status})${suffix}`,
				);
			if (res.status === 400 || res.status === 404)
				return anthropicError(
					400,
					"invalid_request_error",
					`AWS Bedrock rejected the request for ${model}${suffix}`,
				);
			return anthropicError(
				502,
				"api_error",
				`AWS Bedrock returned HTTP ${res.status} for ${model}${suffix}`,
			);
		}
		const mapper: StreamMapper = useResponses
			? new ResponsesToAnthropic({ warn: warnOnce, emitThinking: cfg.emitThinking })
			: new ChatToAnthropic({ warn: warnOnce });
		const tallied: StreamMapper = {
			push: (raw) => record(mapper.push(raw)),
			finish: (r) => record(mapper.finish(r)),
			end: mapper.end ? () => record(mapper.end?.() ?? []) : undefined,
			get done() {
				return mapper.done;
			},
		};
		/** Tally this call from the message_delta usage either mapper emits. */
		function record(evs: AnthropicEvent[]): AnthropicEvent[] {
			for (const ev of evs) {
				if (ev.type !== "message_delta" || !ev.usage || !bedrock) continue;
				const u = ev.usage as Record<string, number>;
				const cached = Number(u.cache_read_input_tokens ?? 0);
				bedrock.tally.add(model, {
					input: Number(u.input_tokens ?? 0) + cached,
					cached,
					output: Number(u.output_tokens ?? 0),
				});
			}
			return evs;
		}
		return reply(body, req, server, res, abort, tallied);
	}

	const server = Bun.serve({
		hostname: cfg.host,
		port: cfg.port,
		maxRequestBodySize: cfg.maxBodyBytes * 2, // we enforce our own cap with an Anthropic-shaped error
		async fetch(req, srv) {
			const url = new URL(req.url);
			if (req.method === "GET" && url.pathname === "/health")
				return Response.json({ ok: true, version: VERSION });
			if (!localAuthorized(req, cfg.localToken)) {
				return anthropicError(401, "authentication_error", "missing or invalid local bridge token");
			}
			if (req.method === "GET" && url.pathname === "/usage") {
				// 204: a session that made no completed call has nothing to report. Not an error —
				// a launcher asking on exit must be able to stay silent without parsing a body.
				if (bedrock) {
					if (bedrock.tally.empty) return new Response(null, { status: 204 });
					const asText =
						url.searchParams.get("format") === "text" ||
						(req.headers.get("accept") ?? "").includes("text/plain");
					return asText
						? new Response(bedrock.tally.text(), { headers: { "Content-Type": "text/plain" } })
						: Response.json(bedrock.tally.json());
				}
				if (!lastUsage) return new Response(null, { status: 204 });
				const wantText =
					url.searchParams.get("format") === "text" ||
					(req.headers.get("accept") ?? "").includes("text/plain");
				if (wantText)
					return new Response(formatUsage(lastUsage), {
						headers: { "Content-Type": "text/plain" },
					});
				return Response.json(lastUsage);
			}
			if (req.method === "POST" && url.pathname === "/v1/messages/count_tokens") {
				const text = await readCapped(req);
				if (text === null)
					return anthropicError(
						413,
						"invalid_request_error",
						`request body exceeds ${cfg.maxBodyBytes} bytes`,
					);
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(text);
				} catch {
					return anthropicError(400, "invalid_request_error", "body is not valid JSON");
				}
				if (
					!bedrock &&
					isClaudeModel(parsed?.model, cfg.claudeHaiku) &&
					hasClaudeLogin(req, cfg.localToken)
				)
					return claudePassthrough(req, text, srv);
				return Response.json({ input_tokens: estimateTokens(parsed) });
			}
			if (req.method === "POST" && url.pathname === "/v1/messages") {
				try {
					return await messages(req, srv);
				} catch (err) {
					cfg.log(`error: ${err instanceof Error ? err.name : "unknown"}`);
					return anthropicError(500, "api_error", "bridge internal error");
				}
			}
			return anthropicError(404, "not_found_error", `no route for ${req.method} ${url.pathname}`);
		},
	});

	let watchdog: ReturnType<typeof setInterval> | undefined;
	if (cfg.parentPid) {
		watchdog = setInterval(() => {
			try {
				process.kill(cfg.parentPid as number, 0);
			} catch {
				server.stop(true);
				process.exit(0);
			}
		}, cfg.watchdogMs ?? 2000);
	}

	return {
		server,
		port: server.port,
		hostname: server.hostname,
		stop() {
			if (watchdog) clearInterval(watchdog);
			server.stop(true);
		},
	};
}

/**
 * Settings that decide where a credential goes are checked before anything is minted or sent (review
 * 2026-12-04, H19/M1): Bun loads a `.env` from the launch folder, so an unchecked override could send the
 * Codex token, the Claude login or the Bedrock key anywhere. Test hosts need CCB_ALLOW_TEST_UPSTREAMS=1.
 * Returns one message per problem; empty = fine.
 */
export function checkCliEnv(env: Record<string, string | undefined>): string[] {
	const errors: string[] = [];
	const testing = env.CCB_ALLOW_TEST_UPSTREAMS === "1";
	const pinned = (name: string, host: string) => {
		const v = env[name];
		if (!v || testing) return;
		let u: URL | null = null;
		try {
			u = new URL(v);
		} catch {}
		if (!u || u.protocol !== "https:" || u.hostname !== host || u.username || u.password)
			errors.push(
				`${name} must be an https://${host} address (other hosts are for tests only: CCB_ALLOW_TEST_UPSTREAMS=1)`,
			);
	};
	pinned("CCB_UPSTREAM", "chatgpt.com");
	pinned("CCB_ANTHROPIC_UPSTREAM", "api.anthropic.com");
	if (env.CCB_PROVIDER === "bedrock") {
		const region = env.CCB_BEDROCK_REGION || "us-west-2";
		if (!AWS_REGION_RE.test(region))
			errors.push(`CCB_BEDROCK_REGION "${region.slice(0, 40)}" is not an AWS region name`);
		else pinned("CCB_BEDROCK_BASE", `bedrock-mantle.${region}.api.aws`);
	}
	const max = env.CCB_MAX_OUTPUT;
	if (max !== undefined && max !== "" && !/^[1-9]\d{0,6}$/.test(max))
		errors.push(`CCB_MAX_OUTPUT must be a positive whole number (got "${max.slice(0, 20)}")`);
	return errors;
}

// ---------- CLI entry (used by the cc-astra launcher) ----------
if (import.meta.main) {
	const env = process.env;
	const token = env.CCB_LOCAL_TOKEN;
	if (!token) {
		console.error("CCB_LOCAL_TOKEN is required (the launcher sets it)");
		process.exit(2);
	}
	const envErrors = checkCliEnv(env);
	if (envErrors.length) {
		for (const e of envErrors) console.error(`[ccb] ${e}`);
		process.exit(2);
	}
	const isBedrock = env.CCB_PROVIDER === "bedrock";
	const bedrockCfg = isBedrock
		? {
				region: env.CCB_BEDROCK_REGION || "us-west-2",
				baseUrl: env.CCB_BEDROCK_BASE || undefined,
				maxOutputTokens: env.CCB_MAX_OUTPUT ? Number(env.CCB_MAX_OUTPUT) : undefined,
			}
		: undefined;
	const bridge = await startBridge({
		host: env.CCB_HOST ?? "127.0.0.1",
		port: Number(env.CCB_PORT ?? 0),
		localToken: token,
		upstream: env.CCB_UPSTREAM ?? DEFAULT_UPSTREAM,
		anthropicUpstream: env.CCB_ANTHROPIC_UPSTREAM || undefined,
		claudeHaiku: env.CCB_CLAUDE_HAIKU === "1",
		requireClaudeLogin: env.CCB_REQUIRE_CLAUDE_LOGIN === "1",
		codexHome: env.CODEX_HOME ?? join(homedir(), ".codex"),
		model: env.CCB_MODEL ?? (isBedrock ? "zai.glm-5" : "gpt-6-astra"),
		smallModel: env.CCB_SMALL_MODEL ?? (isBedrock ? "zai.glm-4.7-flash" : "gpt-5.6-luna"),
		bedrock: bedrockCfg,
		debug: env.CCB_DEBUG === "1",
		log: (line) => console.error(`[ccb] ${line}`),
		maxBodyBytes: 32 * 1024 * 1024,
		maxLineBytes: 1024 * 1024,
		usageFile: env.CCB_USAGE_FILE || undefined,
		reasoningEffort: env.CCB_REASONING || undefined,
		emitThinking: env.CCB_THINKING === "1",
		// Off by default: measured 2026-09-11, the backend echoes "default" and runs no faster with
		// service_tier:"priority" from this client — and if it ever starts applying, it costs ~2×.
		serviceTier: env.CCB_SERVICE_TIER || undefined,
		parentPid: env.CCB_PARENT_PID ? Number(env.CCB_PARENT_PID) : undefined,
		watchdogMs: env.CCB_WATCHDOG_MS ? Number(env.CCB_WATCHDOG_MS) : undefined,
	}).catch((err: unknown) => {
		console.error(`[ccb] cannot start: ${err instanceof Error ? err.message : "unknown error"}`);
		process.exit(3);
	});
	console.log(JSON.stringify({ port: bridge.port }));
}
