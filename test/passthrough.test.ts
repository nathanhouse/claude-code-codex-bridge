// HAL-ID: #HAL-20261009-1620-NH-PT
// Description: Claude models from an Astra session — claude-* goes byte-for-byte to Anthropic with the
// session's own claude.ai login; GPT stays on Codex; the local bridge token never leaves the machine.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBridge } from "../src/bridge";

const ACCESS = "CODEX-ACCESS-SECRET";
const OAUTH = "fake-claude-login-for-tests";
const LOCAL = "local-token-xyz";

const CODEX_SSE = [
	'data: {"type":"response.created","response":{"id":"r1","model":"gpt-5.6-sol"}}\n\n',
	'data: {"type":"response.output_item.added","output_index":0,"item":{"id":"m1","type":"message","status":"in_progress","content":[],"role":"assistant"}}\n\n',
	'data: {"type":"response.output_text.delta","item_id":"m1","output_index":0,"content_index":0,"delta":"gpt"}\n\n',
	'data: {"type":"response.output_item.done","output_index":0,"item":{"id":"m1","type":"message","status":"completed","content":[{"type":"output_text","text":"gpt"}],"role":"assistant"}}\n\n',
	'data: {"type":"response.completed","response":{"id":"r1","status":"completed","usage":{"input_tokens":5,"output_tokens":1}}}\n\n',
].join("");

let codexHits = 0;
let codexAuth = "";
const codex = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(req) {
		codexHits++;
		codexAuth = req.headers.get("authorization") ?? "";
		await req.text();
		return new Response(CODEX_SSE, { headers: { "Content-Type": "text/event-stream" } });
	},
});

let claudeHits = 0;
let claudeReq: { path: string; headers: Record<string, string>; body: string } | null = null;
const anthropic = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(req) {
		claudeHits++;
		const u = new URL(req.url);
		claudeReq = {
			path: u.pathname + u.search,
			headers: Object.fromEntries(req.headers.entries()),
			body: await req.text(),
		};
		if (u.pathname === "/v1/messages/count_tokens") return Response.json({ input_tokens: 4242 });
		if (claudeReq.body.includes('"stream":true'))
			return new Response("event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n", {
				headers: { "Content-Type": "text/event-stream", "anthropic-ratelimit-unified-status": "allowed" },
			});
		return Response.json(
			{ type: "message", role: "assistant", content: [{ type: "text", text: "claude" }], usage: { input_tokens: 3, output_tokens: 1 } },
			{ status: 200, headers: { "request-id": "req_1" } },
		);
	},
});

let home = "";
let bridge: Awaited<ReturnType<typeof startBridge>>;
let opusFirst: Awaited<ReturnType<typeof startBridge>>;
beforeAll(async () => {
	home = mkdtempSync(join(tmpdir(), "ccb-pt-"));
	writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: ACCESS, account_id: "a" } }));
	chmodSync(join(home, "auth.json"), 0o600);
	bridge = await startBridge({
		host: "127.0.0.1",
		port: 0,
		localToken: LOCAL,
		upstream: `http://127.0.0.1:${codex.port}/backend-api/codex`,
		anthropicUpstream: `http://127.0.0.1:${anthropic.port}`,
		codexHome: home,
		model: "gpt-6-astra",
		smallModel: "gpt-5.6-luna",
		debug: false,
		log: () => {},
		maxBodyBytes: 1024 * 1024,
		maxLineBytes: 1024 * 1024,
	});
	// hal-any: an Opus-first session keeps its background (Haiku-class) calls on Claude.
	opusFirst = await startBridge({
		host: "127.0.0.1",
		port: 0,
		localToken: LOCAL,
		upstream: `http://127.0.0.1:${codex.port}/backend-api/codex`,
		anthropicUpstream: `http://127.0.0.1:${anthropic.port}`,
		codexHome: home,
		model: "gpt-6-astra",
		smallModel: "gpt-5.6-luna",
		claudeHaiku: true,
		requireClaudeLogin: true,
		debug: false,
		log: () => {},
		maxBodyBytes: 1024 * 1024,
		maxLineBytes: 1024 * 1024,
	});
});
afterAll(() => {
	bridge.stop();
	opusFirst.stop();
	codex.stop(true);
	anthropic.stop(true);
});

const send = (path: string, body: string, headers: Record<string, string>) =>
	fetch(`http://127.0.0.1:${bridge.port}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", ...headers },
		body,
	});
const session = { Authorization: `Bearer ${OAUTH}`, "x-ccb-token": LOCAL, "anthropic-beta": "oauth-2025-04-20,context-1m" };

describe("Claude models in an Astra session", () => {
	test("Fable → Anthropic, byte-for-byte, with the session's own login and no bridge token", async () => {
		claudeHits = 0;
		codexHits = 0;
		const raw = '{"model":"claude-fable-5-1","max_tokens":10,  "messages":[{"role":"user","content":"hi"}]}';
		const r = await send("/v1/messages?beta=true", raw, session);
		expect(r.status).toBe(200);
		expect(((await r.json()) as { content: { text: string }[] }).content[0]?.text).toBe("claude");
		expect(claudeHits).toBe(1);
		expect(codexHits).toBe(0);
		expect(claudeReq?.path).toBe("/v1/messages?beta=true");
		expect(claudeReq?.body).toBe(raw); // unchanged, so Anthropic's prompt cache and thinking signatures hold
		expect(claudeReq?.headers.authorization).toBe(`Bearer ${OAUTH}`);
		expect(claudeReq?.headers["anthropic-beta"]).toBe("oauth-2025-04-20,context-1m");
		expect(claudeReq?.headers["x-ccb-token"]).toBeUndefined();
		expect(JSON.stringify(claudeReq?.headers)).not.toContain(ACCESS);
		expect(r.headers.get("request-id")).toBe("req_1");
	});

	test("Opus streaming → the SSE stream and rate-limit headers come back untouched", async () => {
		const r = await send("/v1/messages", '{"model":"claude-opus-5-5","max_tokens":10,"stream":true,"messages":[]}', session);
		expect(r.headers.get("content-type")).toContain("text/event-stream");
		expect(r.headers.get("anthropic-ratelimit-unified-status")).toBe("allowed");
		expect(await r.text()).toContain("message_stop");
	});

	test("Sol in the same session → Codex with the Codex token, never the Claude login", async () => {
		claudeHits = 0;
		const r = await send("/v1/messages", '{"model":"gpt-5.6-sol","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}', session);
		expect(r.status).toBe(200);
		expect(claudeHits).toBe(0);
		expect(codexAuth).toBe(`Bearer ${ACCESS}`);
	});

	test("Haiku-class background calls stay on the cheap GPT tier", async () => {
		claudeHits = 0;
		await send("/v1/messages", '{"model":"claude-haiku-5-5","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}', session);
		expect(claudeHits).toBe(0);
	});

	test("count_tokens for a Claude model is answered by Anthropic, not estimated", async () => {
		const r = await send("/v1/messages/count_tokens", '{"model":"claude-opus-5-5","messages":[]}', session);
		expect(((await r.json()) as { input_tokens: number }).input_tokens).toBe(4242);
	});

	test("without the bridge token nothing is forwarded — not even with a valid-looking login", async () => {
		claudeHits = 0;
		const r = await send("/v1/messages", '{"model":"claude-opus-5-5","messages":[]}', { Authorization: `Bearer ${OAUTH}` });
		expect(r.status).toBe(401);
		expect(claudeHits).toBe(0);
	});

	test("the local bridge token is never sent to Anthropic as a credential", async () => {
		claudeHits = 0;
		codexHits = 0;
		const r = await send("/v1/messages", '{"model":"claude-opus-5-5","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}', { Authorization: `Bearer ${LOCAL}` });
		// No Claude login in this session → the old mapping: Opus-class means the configured GPT model.
		expect(r.status).toBe(200);
		expect(claudeHits).toBe(0);
		expect(codexHits).toBe(1);
	});
});

describe("hal-any (Opus first): claudeHaiku", () => {
	test("Haiku-class background calls stay on Claude, not Luna", async () => {
		claudeHits = 0;
		codexHits = 0;
		const r = await fetch(`http://127.0.0.1:${opusFirst.port}/v1/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...session },
			body: '{"model":"claude-haiku-5-5","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}',
		});
		expect(r.status).toBe(200);
		expect(claudeHits).toBe(1);
		expect(codexHits).toBe(0);
	});
	test("without a Claude login a Claude-first session refuses, it does not quietly use GPT", async () => {
		claudeHits = 0;
		codexHits = 0;
		const r = await fetch(`http://127.0.0.1:${opusFirst.port}/v1/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${LOCAL}` },
			body: '{"model":"claude-haiku-5-5","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}',
		});
		expect(r.status).toBe(401);
		expect(claudeHits + codexHits).toBe(0);
	});
});

describe("review 2026-10-09 fixes", () => {
	test("H4: count_tokens over the body cap → 413, nothing forwarded", async () => {
		claudeHits = 0;
		const big = JSON.stringify({ model: "claude-opus-5-5", messages: [{ role: "user", content: "x".repeat(1024 * 1024 + 10) }] });
		const r = await send("/v1/messages/count_tokens", big, session);
		expect(r.status).toBe(413);
		expect(claudeHits).toBe(0);
	});
	test("H1: hal-any (requireClaudeLogin) refuses a Claude model without a Claude login instead of running GPT", async () => {
		codexHits = 0;
		const r = await fetch(`http://127.0.0.1:${opusFirst.port}/v1/messages`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: `Bearer ${LOCAL}` },
			body: '{"model":"claude-opus-5-5","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}',
		});
		expect(r.status).toBe(401);
		expect(await r.text()).toContain("Claude login");
		expect(codexHits).toBe(0);
	});
});

describe("review 2026-10-09 Tier-C hardening (Nathan approved: option A)", () => {
	test("H27: no header carrying the local lock is forwarded, even with x-api-key alongside the lock bearer", async () => {
		claudeHits = 0;
		const r = await send("/v1/messages", '{"model":"claude-opus-5-5","max_tokens":10,"messages":[{"role":"user","content":"hi"}]}', {
			Authorization: `Bearer ${LOCAL}`,
			"x-api-key": "fake-api-key-for-tests",
		});
		expect(r.status).toBe(200);
		expect(claudeHits).toBe(1);
		expect(JSON.stringify(claudeReq?.headers)).not.toContain(LOCAL);
		expect(claudeReq?.headers["x-api-key"]).toBe("fake-api-key-for-tests");
	});

	test("H3: a redirect from an upstream that receives credentials is refused, not followed", async () => {
		let followed = 0;
		const target = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { followed++; return new Response("{}"); } });
		const redirecting = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(null, { status: 307, headers: { location: `http://127.0.0.1:${target.port}/v1/messages` } }),
		});
		const b = await startBridge({
			host: "127.0.0.1", port: 0, localToken: LOCAL,
			upstream: `http://127.0.0.1:${redirecting.port}/backend-api/codex`,
			anthropicUpstream: `http://127.0.0.1:${redirecting.port}`,
			codexHome: home, model: "gpt-6-astra", smallModel: "gpt-5.6-luna",
			debug: false, log: () => {}, maxBodyBytes: 1024 * 1024, maxLineBytes: 1024 * 1024,
		});
		try {
			const body = (model: string) => `{"model":"${model}","max_tokens":10,"stream":true,"messages":[{"role":"user","content":"hi"}]}`;
			const claude = await fetch(`http://127.0.0.1:${b.port}/v1/messages`, { method: "POST", headers: { "Content-Type": "application/json", ...session }, body: body("claude-opus-5-5") });
			const gpt = await fetch(`http://127.0.0.1:${b.port}/v1/messages`, { method: "POST", headers: { "Content-Type": "application/json", ...session }, body: body("gpt-5.6-sol") });
			expect(await claude.text()).toContain("redirect");
			expect(await gpt.text()).toContain("redirect");
			expect(followed).toBe(0);
			expect(claude.status).toBe(502);
			expect(gpt.status).toBe(502);
		} finally {
			b.stop();
			redirecting.stop(true);
			target.stop(true);
		}
	});
});
