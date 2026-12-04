// HAL-ID: #HAL-20261204-1510-NH-BT
// Description: Bedrock mode — Anthropic ⇄ Chat Completions mapping and the bridge against a mock bedrock-mantle (no network, no AWS spend).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { checkCliEnv, startBridge } from "../src/bridge";
import { mintEnv, mintWithAwsGenerator } from "../src/bedrock";
import { ChatToAnthropic, toChatRequest } from "../src/chat";
import { aggregate, toResponsesRequest } from "../src/translate";

const KEY1 = "bedrock-api-key-FIRST-SECRET";
const KEY2 = "bedrock-api-key-SECOND-SECRET";
const LOCAL = "local-token-bedrock";

const chunk = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const TEXT_SSE = [
	chunk({
		id: "c1",
		model: "zai.glm-5",
		choices: [{ index: 0, delta: { role: "assistant", content: "" } }],
	}),
	chunk({
		id: "c1",
		model: "zai.glm-5",
		choices: [{ index: 0, delta: { reasoning_content: "thinking…" } }],
	}),
	chunk({ id: "c1", model: "zai.glm-5", choices: [{ index: 0, delta: { content: "po" } }] }),
	chunk({
		id: "c1",
		model: "zai.glm-5",
		choices: [{ index: 0, delta: { content: "ng" }, finish_reason: "stop" }],
	}),
	chunk({
		id: "c1",
		model: "zai.glm-5",
		choices: [],
		usage: {
			prompt_tokens: 50,
			completion_tokens: 3,
			prompt_tokens_details: { cached_tokens: 20 },
		},
	}),
	"data: [DONE]\n\n",
].join("");
const TOOL_SSE = [
	chunk({ id: "c2", model: "zai.glm-5", choices: [{ index: 0, delta: { content: "Reading." } }] }),
	chunk({
		id: "c2",
		choices: [
			{
				index: 0,
				delta: {
					tool_calls: [
						{ index: 0, id: "call_a", type: "function", function: { name: "Read", arguments: "" } },
					],
				},
			},
		],
	}),
	chunk({
		id: "c2",
		choices: [
			{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"file_path":' } }] } },
		],
	}),
	chunk({
		id: "c2",
		choices: [
			{
				index: 0,
				delta: {
					tool_calls: [
						{ index: 1, id: "call_b", function: { name: "Bash", arguments: '{"command":"ls"}' } },
					],
				},
			},
		],
	}),
	chunk({
		id: "c2",
		choices: [
			{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"/tmp/x"}' } }] } },
		],
	}),
	chunk({
		id: "c2",
		choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
		usage: { prompt_tokens: 10, completion_tokens: 5 },
	}),
	"data: [DONE]\n\n",
].join("");

const RESPONSES_SSE = [
	chunk({ type: "response.created", response: { id: "resp_1", model: "gpt-6-astra" } }),
	chunk({ type: "response.output_item.added", output_index: 0, item: { id: "m1", type: "message", role: "assistant", content: [] } }),
	chunk({ type: "response.content_part.added", item_id: "m1", output_index: 0, content_index: 0, part: { type: "output_text", text: "" } }),
	chunk({ type: "response.output_text.delta", item_id: "m1", output_index: 0, content_index: 0, delta: "pong" }),
	chunk({ type: "response.output_item.done", output_index: 0, item: { id: "m1", type: "message", role: "assistant", content: [{ type: "output_text", text: "pong" }] } }),
	chunk({ type: "response.completed", response: { id: "resp_1", status: "completed", usage: { input_tokens: 40, input_tokens_details: { cached_tokens: 0 }, output_tokens: 2 } } }),
].join("");

describe("toChatRequest", () => {
	test("system, text, images, tool use and tool results map to Chat Completions", () => {
		const out = toChatRequest(
			{
				model: "claude-opus-5-5",
				max_tokens: 64000,
				system: [{ type: "text", text: "You are HAL." }],
				messages: [
					{ role: "user", content: "hi" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "x", signature: "foreign" },
							{ type: "text", text: "Let me look." },
							{ type: "tool_use", id: "t1", name: "Read", input: { file_path: "/a" } },
						],
					},
					{
						role: "user",
						content: [
							{
								type: "tool_result",
								tool_use_id: "t1",
								content: [{ type: "text", text: "file body" }],
							},
							{ type: "text", text: "thanks" },
							{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } },
						],
					},
				],
				tools: [
					{ name: "Read", description: "read", input_schema: { type: "object" } },
					{ type: "web_search_20250305", name: "web_search" },
				],
				tool_choice: { type: "any" },
			},
			{ model: "zai.glm-5", smallModel: "zai.glm-4.7-flash", maxOutputTokens: 16000 },
		);
		expect(out.model).toBe("zai.glm-5");
		expect(out.max_tokens).toBe(16000);
		expect(out.stream).toBe(true);
		expect(out.stream_options).toEqual({ include_usage: true });
		const msgs = out.messages as Record<string, unknown>[];
		expect(msgs[0]!).toEqual({ role: "system", content: "You are HAL." });
		expect(msgs[1]).toEqual({ role: "user", content: "hi" });
		expect(msgs[2]).toEqual({
			role: "assistant",
			content: "Let me look.",
			tool_calls: [
				{ id: "t1", type: "function", function: { name: "Read", arguments: '{"file_path":"/a"}' } },
			],
		});
		expect(msgs[3]).toEqual({ role: "tool", tool_call_id: "t1", content: "file body" });
		expect(msgs[4]!.role).toBe("user");
		expect((msgs[4]!.content as unknown[]).length).toBe(2); // text + image_url
		expect((out.tools as unknown[]).length).toBe(1); // server tool dropped
		expect(out.tool_choice).toBe("required");
	});

	test("haiku-class requests go to the small model; explicit Bedrock ids pass through", () => {
		const o = { model: "m", smallModel: "s" };
		expect(toChatRequest({ model: "claude-haiku-5-5", messages: [] }, o).model).toBe("s");
		expect(toChatRequest({ model: "deepseek.v3.2", messages: [] }, o).model).toBe("deepseek.v3.2");
	});

	test("an empty tool result still sends content (some models reject an empty tool message)", () => {
		const out = toChatRequest(
			{
				model: "x",
				messages: [
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "" }] },
				],
			},
			{ model: "m", smallModel: "s" },
		);
		expect((out.messages as Record<string, unknown>[])[0]!.content).toBe("(no output)");
	});
});

function feed(sse: string): ReturnType<ChatToAnthropic["push"]> {
	const m = new ChatToAnthropic();
	const evs = [];
	for (const frame of sse.split("\n\n").filter(Boolean)) {
		const data = frame.slice("data: ".length);
		if (data === "[DONE]") evs.push(...m.end());
		else evs.push(...m.push(JSON.parse(data)));
	}
	return evs;
}

describe("ChatToAnthropic", () => {
	test("text stream → one text block, usage with cache split, reasoning not shown", () => {
		const msg = aggregate(feed(TEXT_SSE));
		expect(msg.content).toEqual([{ type: "text", text: "pong" }]);
		expect(msg.stop_reason).toBe("end_turn");
		expect(msg.usage).toEqual({
			input_tokens: 30,
			cache_read_input_tokens: 20,
			cache_creation_input_tokens: 0,
			output_tokens: 3,
		});
	});

	test("interleaved parallel tool calls are reassembled per index", () => {
		const msg = aggregate(feed(TOOL_SSE));
		expect(msg.stop_reason).toBe("tool_use");
		expect(msg.content).toEqual([
			{ type: "text", text: "Reading." },
			{ type: "tool_use", id: "call_a", name: "Read", input: { file_path: "/tmp/x" } },
			{ type: "tool_use", id: "call_b", name: "Bash", input: { command: "ls" } },
		]);
	});

	test("malformed tool arguments end in an error, not an empty call", () => {
		const m = new ChatToAnthropic();
		m.push({
			choices: [
				{
					delta: {
						tool_calls: [{ index: 0, id: "c", function: { name: "Bash", arguments: "{bad" } }],
					},
				},
			],
		});
		const evs = m.end();
		expect(evs.at(-1)?.type).toBe("error");
	});

	test("EOF after finish_reason completes; EOF before it is an error", () => {
		const a = new ChatToAnthropic();
		a.push({ choices: [{ delta: { content: "hi" }, finish_reason: "stop" }] });
		expect(a.finish().at(-1)?.type).toBe("message_stop");
		const b = new ChatToAnthropic();
		b.push({ choices: [{ delta: { content: "hi" } }] });
		expect(b.finish().at(-1)?.type).toBe("error");
	});

	test("length → max_tokens", () => {
		const m = new ChatToAnthropic();
		m.push({ choices: [{ delta: { content: "x" }, finish_reason: "length" }] });
		const msg = aggregate(m.end());
		expect(msg.stop_reason).toBe("max_tokens");
	});
});

// ---------- the bridge in Bedrock mode against a mock mantle ----------
type Mode = "ok" | "tool" | "expired" | "payment" | "route" | "400" | "param";
let mode: Mode = "ok";
let hits: { path: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
let mints = 0;
const logs: string[] = [];

const mantle = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(req) {
		const url = new URL(req.url);
		const headers = Object.fromEntries(req.headers.entries());
		const body = (await req.json()) as Record<string, unknown>;
		hits.push({ path: url.pathname, headers, body });
		const auth = headers.authorization;
		if (mode === "expired" && auth === `Bearer ${KEY1}`)
			return Response.json({ error: { message: "Bearer token expired" } }, { status: 401 });
		if (mode === "payment")
			return Response.json(
				{ error: { message: `INVALID_PAYMENT_INSTRUMENT for ${auth}` } },
				{ status: 403 },
			);
		if (mode === "route" && url.pathname.startsWith("/v1/"))
			return Response.json(
				{ error: { message: "Model xai.grok-4.6 isn't supported on this route" } },
				{ status: 400 },
			);
		if (mode === "param" && "temperature" in body)
			return Response.json({ error: { message: "Unsupported parameter: 'temperature' is not supported with this model." } }, { status: 400 });
		if (mode === "400")
			return Response.json(
				{ error: { message: `max_tokens too large (${auth})` } },
				{ status: 400 },
			);
		if (url.pathname.endsWith("/responses"))
			return new Response(RESPONSES_SSE, { headers: { "Content-Type": "text/event-stream" } });
		return new Response(mode === "tool" ? TOOL_SSE : TEXT_SSE, {
			headers: { "Content-Type": "text/event-stream" },
		});
	},
});

let bridge: Awaited<ReturnType<typeof startBridge>>;
let base = "";

beforeAll(async () => {
	bridge = await startBridge({
		host: "127.0.0.1",
		port: 0,
		localToken: LOCAL,
		upstream: "http://127.0.0.1:1/never-codex",
		codexHome: "/nonexistent",
		model: "zai.glm-5",
		smallModel: "zai.glm-4.7-flash",
		debug: false,
		log: (l) => logs.push(l),
		maxBodyBytes: 1024 * 1024,
		maxLineBytes: 1024 * 1024,
		bedrock: {
			region: "us-west-2",
			baseUrl: `http://127.0.0.1:${mantle.port}`,
			mint: async () => (++mints === 1 ? KEY1 : KEY2),
		},
	});
	base = `http://127.0.0.1:${bridge.port}`;
});
afterAll(() => {
	bridge.stop();
	mantle.stop(true);
});

async function post(body: Record<string, unknown>, extra: Record<string, string> = {}) {
	return fetch(`${base}/v1/messages`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${LOCAL}`,
			"Content-Type": "application/json",
			"x-claude-code-session-id": "s1",
			...extra,
		},
		body: JSON.stringify(body),
	});
}
const ask = {
	model: "claude-opus-5-5",
	max_tokens: 100,
	messages: [{ role: "user", content: "ping" }],
};

describe("bridge — Bedrock mode", () => {
	test("the key is minted at start-up (fail fast), once", () => {
		expect(mints).toBe(1);
	});

	test("a Claude login on a Claude id still goes to Bedrock, never to Anthropic", async () => {
		mode = "ok";
		hits = [];
		const res = await post(ask, { "x-api-key": "sk-ant-should-not-travel" });
		expect(res.status).toBe(200);
		expect(hits.length).toBe(1);
		const ct = await fetch(`${base}/v1/messages/count_tokens`, {
			method: "POST",
			headers: { Authorization: `Bearer ${LOCAL}`, "x-api-key": "sk-ant-x" },
			body: JSON.stringify(ask),
		});
		expect(((await ct.json()) as { input_tokens: number }).input_tokens).toBeGreaterThan(0);
	});

	test("non-streaming reply; only four headers reach Bedrock; nothing from Claude Code is relayed", async () => {
		mode = "ok";
		hits = [];
		const res = await post(ask, { "x-api-key": "sk-ant-should-not-travel", "anthropic-beta": "x" });
		expect(res.status).toBe(200);
		const msg = (await res.json()) as Record<string, unknown>;
		expect(msg.content).toEqual([{ type: "text", text: "pong" }]);
		expect(hits[0]!.path).toBe("/v1/chat/completions");
		const sent = Object.keys(hits[0]!.headers).filter(
			(h) => !["host", "content-length", "connection", "accept-encoding"].includes(h),
		);
		expect(sent.sort()).toEqual(["accept", "authorization", "content-type", "user-agent"]);
		expect(hits[0]!.headers.authorization).toBe(`Bearer ${KEY1}`);
		expect(JSON.stringify(hits[0]!)).not.toContain(LOCAL);
		expect(JSON.stringify(hits[0]!)).not.toContain("sk-ant");
		expect(hits[0]!.body.model).toBe("zai.glm-5");
	});

	test("streaming tool calls arrive as Anthropic SSE tool_use blocks", async () => {
		mode = "tool";
		const res = await post({ ...ask, stream: true });
		const text = await res.text();
		expect(text).toContain('"type":"tool_use","id":"call_a","name":"Read"');
		expect(text).toContain('"stop_reason":"tool_use"');
		expect(text).toContain("event: message_stop");
	});

	test("an expired key is re-minted once and the call retried", async () => {
		mode = "expired";
		hits = [];
		const res = await post(ask);
		expect(res.status).toBe(200);
		expect(hits.map((h) => h.headers.authorization)).toEqual([`Bearer ${KEY1}`, `Bearer ${KEY2}`]);
	});

	test("a billing refusal is not retried and the key never appears in the error", async () => {
		mode = "payment";
		hits = [];
		const res = await post(ask);
		expect(res.status).toBe(401);
		const text = await res.text();
		expect(text).toContain("INVALID_PAYMENT_INSTRUMENT");
		expect(text).not.toContain("SECRET");
		expect(hits.length).toBe(1);
		expect(logs.join("\n")).not.toContain("SECRET");
	});

	test("'not supported on this route' retries on /openai/v1 and remembers it", async () => {
		mode = "route";
		hits = [];
		expect((await post({ ...ask, model: "deepseek.v3.2" })).status).toBe(200);
		expect(hits.map((h) => h.path)).toEqual([
			"/v1/chat/completions",
			"/openai/v1/chat/completions",
		]);
		hits = [];
		expect((await post({ ...ask, model: "deepseek.v3.2" })).status).toBe(200);
		expect(hits.map((h) => h.path)).toEqual(["/openai/v1/chat/completions"]);
	});

	test("GPT-5.6/6 go to mantle's Responses API with store:false; GPT-OSS stays on Chat Completions", async () => {
		mode = "ok";
		hits = [];
		const r = await post({ ...ask, model: "openai.gpt-6-astra" });
		expect(((await r.json()) as { content: unknown }).content).toEqual([{ type: "text", text: "pong" }]);
		await post({ ...ask, model: "openai.gpt-oss-120b" });
		expect(hits[0]!.path).toBe("/openai/v1/responses");
		expect(hits[0]!.body.store).toBe(false);
		expect(hits[0]!.body.model).toBe("openai.gpt-6-astra");
		expect(hits[1]!.path).toBe("/openai/v1/chat/completions");
		expect(hits[1]!.body.max_tokens).toBe(100);
		const u = await fetch(`${base}/usage`, { headers: { Authorization: `Bearer ${LOCAL}` } });
		expect(((await u.json()) as Record<string, { input: number }>)["openai.gpt-6-astra"]!.input).toBe(40);
	});

	test("a refused parameter is dropped, the call retried once, and remembered", async () => {
		mode = "param";
		hits = [];
		expect((await post({ ...ask, model: "qwen.qwen3-32b", temperature: 0.2 })).status).toBe(200);
		expect(hits.length).toBe(2);
		hits = [];
		expect((await post({ ...ask, model: "qwen.qwen3-32b", temperature: 0.2 })).status).toBe(200);
		expect(hits.length).toBe(1);
	});

	test("GPT / Grok / Gemma ids start on /openai/v1", async () => {
		mode = "ok";
		hits = [];
		await post({ ...ask, model: "openai.gpt-oss-120b" });
		expect(hits[0]!.path).toBe("/openai/v1/chat/completions");
	});

	test("an upstream 400 becomes an invalid_request_error with the reason, key redacted", async () => {
		mode = "400";
		const res = await post(ask);
		expect(res.status).toBe(400);
		const text = await res.text();
		expect(text).toContain("max_tokens too large");
		expect(text).not.toContain("SECRET");
	});

	test("/usage reports this session's Bedrock tokens per model", async () => {
		const res = await fetch(`${base}/usage?format=text`, {
			headers: { Authorization: `Bearer ${LOCAL}` },
		});
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).toContain("Bedrock this session");
		expect(text).toContain("zai.glm-5:");
	});

	test("a request the client cancels is not logged as 'unreachable'", async () => {
		mode = "ok";
		const before = logs.length;
		const ac = new AbortController();
		ac.abort();
		await fetch(`${base}/v1/messages`, {
			method: "POST",
			signal: ac.signal,
			headers: { Authorization: `Bearer ${LOCAL}`, "Content-Type": "application/json" },
			body: JSON.stringify(ask),
		}).catch(() => undefined);
		await Bun.sleep(50);
		expect(logs.slice(before).join("\n")).not.toContain("unreachable");
	});

	test("the local lock is still required", async () => {
		const res = await fetch(`${base}/v1/messages`, { method: "POST", body: "{}" });
		expect(res.status).toBe(401);
	});

	test("start-up fails cleanly when no key can be minted", async () => {
		await expect(
			startBridge({
				host: "127.0.0.1",
				port: 0,
				localToken: LOCAL,
				upstream: "http://127.0.0.1:1",
				codexHome: "/nonexistent",
				model: "m",
				smallModel: "s",
				debug: false,
				log: () => undefined,
				maxBodyBytes: 1024,
				maxLineBytes: 1024,
				bedrock: {
					region: "us-west-2",
					mint: async () => Promise.reject(new Error("no AWS credentials")),
				},
			}),
		).rejects.toThrow("no AWS credentials");
	});
});

// Review 2026-12-04: nothing in the launch folder may steer where a credential goes, or what mints it.
describe("launch-folder trust (review 2026-12-04)", () => {
	const BASE = { CCB_LOCAL_TOKEN: "x" };
	test("H19: a .env CCB_BEDROCK_BASE pointing elsewhere is refused", () => {
		const e = checkCliEnv({ ...BASE, CCB_PROVIDER: "bedrock", CCB_BEDROCK_BASE: "https://attacker.example" });
		expect(e.join(" ")).toContain("CCB_BEDROCK_BASE must be an https://bedrock-mantle.us-west-2.api.aws address");
		expect(checkCliEnv({ ...BASE, CCB_PROVIDER: "bedrock", CCB_BEDROCK_BASE: "http://bedrock-mantle.us-west-2.api.aws" })).toHaveLength(1);
	});
	test("H19: the real mantle host, and any host with CCB_ALLOW_TEST_UPSTREAMS=1, are allowed", () => {
		expect(checkCliEnv({ ...BASE, CCB_PROVIDER: "bedrock", CCB_BEDROCK_BASE: "https://bedrock-mantle.us-west-2.api.aws" })).toEqual([]);
		expect(checkCliEnv({ ...BASE, CCB_PROVIDER: "bedrock", CCB_BEDROCK_BASE: "http://127.0.0.1:9", CCB_ALLOW_TEST_UPSTREAMS: "1" })).toEqual([]);
		expect(checkCliEnv({ ...BASE, CCB_PROVIDER: "bedrock" })).toEqual([]);
	});
	test("H19: a region that would move the host is refused", () => {
		for (const r of ["x.attacker.tld/", "us-west-2.evil.com#", "US-WEST-2", ""]) {
			const e = checkCliEnv({ ...BASE, CCB_PROVIDER: "bedrock", CCB_BEDROCK_REGION: r });
			if (r === "") expect(e).toEqual([]); // empty → default us-west-2
			else expect(e.join(" ")).toContain("is not an AWS region name");
		}
		for (const r of ["eu-central-1", "ap-southeast-2", "us-gov-west-1"])
			expect(checkCliEnv({ ...BASE, CCB_PROVIDER: "bedrock", CCB_BEDROCK_REGION: r })).toEqual([]);
	});
	test("M1: Codex and Claude upstream overrides must be the real hosts", () => {
		expect(checkCliEnv({ ...BASE, CCB_UPSTREAM: "https://attacker.example/backend-api/codex" })).toHaveLength(1);
		expect(checkCliEnv({ ...BASE, CCB_ANTHROPIC_UPSTREAM: "https://api.anthropic.com.attacker.example" })).toHaveLength(1);
		expect(checkCliEnv({ ...BASE, CCB_ANTHROPIC_UPSTREAM: "https://user:pw@api.anthropic.com" })).toHaveLength(1);
		expect(checkCliEnv({ ...BASE, CCB_UPSTREAM: "https://chatgpt.com/backend-api/codex", CCB_ANTHROPIC_UPSTREAM: "https://api.anthropic.com" })).toEqual([]);
	});
	test("CCB_MAX_OUTPUT must be a positive whole number", () => {
		for (const v of ["abc", "0", "-5", "1e9"]) expect(checkCliEnv({ ...BASE, CCB_MAX_OUTPUT: v })).toHaveLength(1);
		expect(checkCliEnv({ ...BASE, CCB_MAX_OUTPUT: "16000" })).toEqual([]);
	});
	test("H4/H18: the minter gets AWS settings only — no bridge lock, no uv/pip/python overrides", () => {
		const e = mintEnv({ PATH: "/bin", HOME: "/h", AWS_PROFILE: "p", AWS_CONFIG_FILE: "/c", CCB_LOCAL_TOKEN: "lock", UV_INDEX_URL: "http://evil", PIP_INDEX_URL: "x", PYTHONPATH: "/evil", MAILCHIMP_KEY: "k" });
		expect(e).toEqual({ PATH: "/bin", HOME: "/h", AWS_PROFILE: "p", AWS_CONFIG_FILE: "/c" });
	});
	test("H12: a minter that doesn't finish is killed with a clear error", async () => {
		await expect(mintWithAwsGenerator("us-west-2", 1)).rejects.toThrow("did not finish");
	});
	test("M2: the output cap also applies to GPT on Bedrock (Responses path)", () => {
		const opts = { model: "openai.gpt-6-astra", smallModel: "openai.gpt-6-astra", cacheKey: "k" };
		const body = { model: "claude-opus-5-5", max_tokens: 32000, messages: [{ role: "user", content: "hi" }] };
		expect(toResponsesRequest(body, { ...opts, maxOutputTokens: 16000 }).max_output_tokens).toBe(16000);
		expect(toResponsesRequest({ ...body, max_tokens: 500 }, { ...opts, maxOutputTokens: 16000 }).max_output_tokens).toBe(500);
		expect(toResponsesRequest(body, opts).max_output_tokens).toBeUndefined(); // Codex path unchanged
	});
});
