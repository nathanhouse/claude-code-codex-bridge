// HAL-ID: #HAL-20261204-1500-NH-CC
// Description: Pure translation between the Anthropic Messages API (what Claude Code speaks) and OpenAI Chat Completions (what AWS Bedrock mantle serves for GLM, DeepSeek, Kimi, Qwen, Mistral, GPT-OSS, Grok…).
import { type AnthropicEvent, InvalidRequestError, mapModel } from "./translate";

type Json = Record<string, unknown>;
type Block = Json & { type: string };

export interface ChatMapOptions {
	/** Model for Opus/Sonnet-class (and unknown claude-*) requests. */
	model: string;
	/** Model for Haiku-class background requests. */
	smallModel: string;
	warn?: (msg: string) => void;
	/** Cap on max_tokens sent upstream (models reject more than they support). Unset = pass Claude Code's value. */
	maxOutputTokens?: number;
}

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

function blocksOf(content: unknown): Block[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (Array.isArray(content))
		return content.filter(
			(b): b is Block => !!b && typeof b === "object" && typeof (b as Block).type === "string",
		);
	return [];
}

function systemText(system: unknown): string {
	if (typeof system === "string") return system;
	if (Array.isArray(system))
		return system
			.filter((b): b is Block => !!b && typeof b === "object" && (b as Block).type === "text")
			.map((b) => String(b.text ?? ""))
			.join("\n\n");
	return "";
}

function toolResultText(block: Block): string {
	const c = block.content;
	let text = "";
	if (typeof c === "string") text = c;
	else if (Array.isArray(c))
		text = c
			.map((p: Block) =>
				p?.type === "text" ? String(p.text ?? "") : p?.type === "image" ? "[image omitted]" : "",
			)
			.filter(Boolean)
			.join("\n");
	return block.is_error ? `[tool error] ${text}` : text;
}

function imagePart(block: Block, where: string): Json {
	const src = (block.source ?? {}) as Json;
	if (src.type !== "base64")
		throw new InvalidRequestError(`${where}.source.type: only "base64" is supported`);
	const media = String(src.media_type ?? "");
	if (!IMAGE_TYPES.has(media))
		throw new InvalidRequestError(`${where}.source.media_type: unsupported "${media}"`);
	return {
		type: "image_url",
		image_url: { url: `data:${media};base64,${String(src.data ?? "")}` },
	};
}

/** A user turn: tool results become `tool` messages (they must directly follow the assistant's tool_calls), then the rest. */
function userMessages(blocks: Block[], where: string): Json[] {
	const out: Json[] = [];
	const parts: Json[] = [];
	blocks.forEach((b, j) => {
		if (b.type === "tool_result")
			out.push({
				role: "tool",
				tool_call_id: String(b.tool_use_id ?? ""),
				content: toolResultText(b) || "(no output)",
			});
		else if (b.type === "text") parts.push({ type: "text", text: String(b.text ?? "") });
		else if (b.type === "image") parts.push(imagePart(b, `${where}.content[${j}]`));
	});
	if (parts.length) {
		const textOnly = parts.every((p) => p.type === "text");
		out.push({
			role: "user",
			content: textOnly ? parts.map((p) => String(p.text)).join("\n\n") : parts,
		});
	}
	return out;
}

/** An assistant turn: text joined, tool_use → tool_calls. Thinking blocks are not replayed (Chat Completions has no slot for them). */
function assistantMessage(blocks: Block[]): Json | null {
	const text: string[] = [];
	const calls: Json[] = [];
	for (const b of blocks) {
		if (b.type === "text" && String(b.text ?? "")) text.push(String(b.text));
		else if (b.type === "tool_use")
			calls.push({
				id: String(b.id ?? ""),
				type: "function",
				function: { name: String(b.name ?? ""), arguments: JSON.stringify(b.input ?? {}) },
			});
	}
	if (!text.length && !calls.length) return null;
	const msg: Json = { role: "assistant", content: text.length ? text.join("\n") : null };
	if (calls.length) msg.tool_calls = calls;
	return msg;
}

function mapToolChoice(tc: unknown): unknown {
	if (!tc || typeof tc !== "object") return undefined;
	const c = tc as Json;
	switch (c.type) {
		case "auto":
			return "auto";
		case "any":
			return "required";
		case "none":
			return "none";
		case "tool":
			return { type: "function", function: { name: String(c.name ?? "") } };
		default:
			return undefined;
	}
}

export function toChatRequest(body: Json, opts: ChatMapOptions): Json {
	const messages: Json[] = [];
	const sys = systemText(body.system);
	if (sys) messages.push({ role: "system", content: sys });
	const input = Array.isArray(body.messages) ? (body.messages as Json[]) : [];
	input.forEach((m, i) => {
		const blocks = blocksOf(m.content);
		if (m.role === "assistant") {
			const a = assistantMessage(blocks);
			if (a) messages.push(a);
		} else messages.push(...userMessages(blocks, `messages[${i}]`));
	});

	const out: Json = {
		model: mapModel(body.model, opts),
		messages,
		stream: true,
		stream_options: { include_usage: true },
	};
	if (typeof body.max_tokens === "number") {
		out.max_tokens = opts.maxOutputTokens
			? Math.min(body.max_tokens, opts.maxOutputTokens)
			: body.max_tokens;
	}
	if (typeof body.temperature === "number") out.temperature = body.temperature;
	if (typeof body.top_p === "number") out.top_p = body.top_p;
	if (Array.isArray(body.stop_sequences) && body.stop_sequences.length)
		out.stop = body.stop_sequences;

	if (Array.isArray(body.tools)) {
		const tools: Json[] = [];
		for (const t of body.tools as Json[]) {
			if (
				t &&
				typeof t === "object" &&
				typeof t.name === "string" &&
				(!t.type || t.type === "custom")
			)
				tools.push({
					type: "function",
					function: {
						name: t.name,
						description: String(t.description ?? ""),
						parameters: t.input_schema ?? { type: "object", properties: {} },
					},
				});
			else
				opts.warn?.(
					`dropping unsupported tool type "${String((t as Json)?.type ?? "?")}" (${String((t as Json)?.name ?? "")})`,
				);
		}
		if (tools.length) {
			out.tools = tools;
			const choice = mapToolChoice(body.tool_choice);
			if (choice !== undefined) out.tool_choice = choice;
		}
	}
	return out;
}

// ---------- response: Chat Completions stream chunks → Anthropic events ----------
interface PendingTool {
	id: string;
	name: string;
	args: string[];
	bytes: number;
}

export interface ChatUsage {
	input: number;
	cached: number;
	output: number;
}

export class ChatToAnthropic {
	private started = false;
	private finished = false;
	private nextIndex = 0;
	private textIndex: number | null = null;
	private readonly tools = new Map<number, PendingTool>();
	private finishReason: string | null = null;
	private usage: Json | null = null;
	private model = "";
	private reasoningChars = 0;
	private sawText = false;
	private readonly maxArgBytes: number;
	private readonly warn: (msg: string) => void;
	/** Token counts once the stream completes (for the session's spend tally). */
	finalUsage: ChatUsage | null = null;

	constructor(opts: { maxArgBytes?: number; warn?: (msg: string) => void } = {}) {
		this.maxArgBytes = opts.maxArgBytes ?? 4 * 1024 * 1024;
		this.warn = opts.warn ?? (() => undefined);
	}

	get done(): boolean {
		return this.finished;
	}

	push(raw: unknown): AnthropicEvent[] {
		const out: AnthropicEvent[] = [];
		if (this.finished || !raw || typeof raw !== "object") return out;
		const chunk = raw as Json;
		if (chunk.error) {
			const e = chunk.error as Json;
			return this.fail(out, String(e?.message ?? "upstream error"));
		}
		this.ensureStarted(out, chunk);
		if (chunk.usage && typeof chunk.usage === "object") this.usage = chunk.usage as Json;
		const choices = Array.isArray(chunk.choices) ? (chunk.choices as Json[]) : [];
		for (const choice of choices) {
			const delta = (choice.delta ?? {}) as Json;
			const reasoning = delta.reasoning_content ?? delta.reasoning;
			if (typeof reasoning === "string") this.reasoningChars += reasoning.length; // not shown: see README
			if (typeof delta.content === "string" && delta.content) {
				if (this.textIndex === null) {
					this.textIndex = this.nextIndex++;
					out.push({
						type: "content_block_start",
						index: this.textIndex,
						content_block: { type: "text", text: "" },
					});
				}
				this.sawText = true;
				out.push({
					type: "content_block_delta",
					index: this.textIndex,
					delta: { type: "text_delta", text: delta.content },
				});
			}
			if (Array.isArray(delta.tool_calls)) {
				for (const tc of delta.tool_calls as Json[]) {
					const i = Number(tc.index ?? 0);
					let t = this.tools.get(i);
					if (!t) {
						t = { id: "", name: "", args: [], bytes: 0 };
						this.tools.set(i, t);
					}
					if (typeof tc.id === "string" && tc.id) t.id = tc.id;
					const fn = (tc.function ?? {}) as Json;
					if (typeof fn.name === "string" && fn.name && !t.name) t.name = fn.name;
					if (typeof fn.arguments === "string") {
						t.bytes += Buffer.byteLength(fn.arguments, "utf8");
						if (t.bytes > this.maxArgBytes) return this.fail(out, "tool call arguments too large");
						t.args.push(fn.arguments);
					}
				}
			}
			if (typeof choice.finish_reason === "string" && choice.finish_reason)
				this.finishReason = choice.finish_reason;
		}
		return out;
	}

	/** `data: [DONE]` — the stream's normal end. */
	end(): AnthropicEvent[] {
		const out: AnthropicEvent[] = [];
		if (this.finished) return out;
		if (this.finishReason === null && !this.started)
			return this.fail(out, "upstream ended without a reply");
		this.complete(out);
		return out;
	}

	/** Upstream EOF or failure without `[DONE]`. A stream that already said why it stopped still completes. */
	finish(reason = "upstream ended before completion"): AnthropicEvent[] {
		const out: AnthropicEvent[] = [];
		if (this.finished) return out;
		if (this.finishReason !== null && reason === "upstream ended before completion") {
			this.complete(out);
			return out;
		}
		return this.fail(out, reason);
	}

	private ensureStarted(out: AnthropicEvent[], chunk: Json): void {
		if (this.started) return;
		this.started = true;
		this.model = String(chunk.model ?? "");
		out.push({
			type: "message_start",
			message: {
				id: String(chunk.id ?? "msg_bridge"),
				type: "message",
				role: "assistant",
				model: this.model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: {
					input_tokens: 0,
					cache_creation_input_tokens: 0,
					cache_read_input_tokens: 0,
					output_tokens: 0,
				},
			},
		});
	}

	private complete(out: AnthropicEvent[]): void {
		if (!this.started) this.ensureStarted(out, {});
		if (this.textIndex !== null) out.push({ type: "content_block_stop", index: this.textIndex });
		const calls = [...this.tools.entries()].sort((a, b) => a[0] - b[0]);
		for (const [, t] of calls) {
			if (!t.name) return void this.fail(out, "upstream tool call arrived without a name");
			const args = t.args.join("");
			if (args) {
				try {
					JSON.parse(args);
				} catch {
					return void this.fail(
						out,
						`tool call "${t.name}" returned arguments that are not valid JSON`,
					);
				}
			}
			const index = this.nextIndex++;
			out.push({
				type: "content_block_start",
				index,
				content_block: {
					type: "tool_use",
					id: t.id || `toolu_bridge_${index}`,
					name: t.name,
					input: {},
				},
			});
			if (args)
				out.push({
					type: "content_block_delta",
					index,
					delta: { type: "input_json_delta", partial_json: args },
				});
			out.push({ type: "content_block_stop", index });
		}
		if (!this.sawText && !calls.length && this.reasoningChars)
			this.warn(
				`model returned only reasoning (${this.reasoningChars} chars), no answer — raise max_tokens`,
			);
		const u = (this.usage ?? {}) as Json;
		if (!this.usage)
			this.warn("upstream reported no usage — Claude Code's context accounting will be wrong");
		const details = (u.prompt_tokens_details ?? {}) as Json;
		const cached = Number(details.cached_tokens ?? 0) || 0;
		const input = Number(u.prompt_tokens ?? 0) || 0;
		const output = Number(u.completion_tokens ?? 0) || 0;
		this.finalUsage = { input, cached, output };
		out.push({
			type: "message_delta",
			delta: { stop_reason: this.stopReason(calls.length > 0), stop_sequence: null },
			usage: {
				input_tokens: Math.max(0, input - cached),
				cache_read_input_tokens: cached,
				cache_creation_input_tokens: 0,
				output_tokens: output,
			},
		});
		out.push({ type: "message_stop" });
		this.finished = true;
	}

	private stopReason(hasTools: boolean): string {
		switch (this.finishReason) {
			case "length":
				return "max_tokens";
			case "content_filter":
				return "refusal";
			case "tool_calls":
				return "tool_use";
			default:
				return hasTools ? "tool_use" : "end_turn";
		}
	}

	private fail(out: AnthropicEvent[], message: string): AnthropicEvent[] {
		if (this.finished) return out;
		this.finished = true;
		out.push({ type: "error", error: { type: "api_error", message } });
		return out;
	}
}
