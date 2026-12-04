// HAL-ID: #HAL-20261204-1505-NH-BR
// Description: AWS Bedrock (mantle) upstream for the bridge — short-term API key minted locally from the AWS CLI login, route choice per model, and a per-session token tally.

import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Bedrock short-term keys live at most 12 h; mint a fresh one well before that. */
const TOKEN_MAX_AGE_MS = 11 * 60 * 60 * 1000;
const MINT_TIMEOUT_MS = 30_000;

/** A private (0700) folder the minter runs in, so nothing in the launch folder is read. */
function mintDir(): string {
	const dir = join(tmpdir(), `ccb-mint-${process.getuid?.() ?? "u"}`);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return dir;
}

/**
 * Only what the AWS SDK and uv need: never the bridge's own lock (CCB_*), never UV_/PIP_/PYTHON* overrides
 * (H4, H18). AWS_* covers profiles, SSO, config/credential file paths and env credentials.
 */
export function mintEnv(env: Record<string, string | undefined>): Record<string, string> {
	const keep: Record<string, string> = {};
	for (const [k, v] of Object.entries(env)) {
		if (v === undefined) continue;
		if (
			k === "PATH" ||
			k === "HOME" ||
			k === "USER" ||
			k === "TMPDIR" ||
			k === "LANG" ||
			k.startsWith("AWS_")
		)
			keep[k] = v;
	}
	return keep;
}

/** AWS region names look like us-west-2 / ap-southeast-1 / us-gov-west-1; anything else could move the host. */
export const AWS_REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;

export interface BedrockOptions {
	region: string;
	/** Override the upstream base (tests only). Default https://bedrock-mantle.{region}.api.aws */
	baseUrl?: string;
	/** Returns a fresh bearer token. Default: AWS's official aws-bedrock-token-generator via uv. */
	mint?: () => Promise<string>;
}

/**
 * Mint a short-term Bedrock API key with AWS's official generator (SigV4 presign, done locally — no network
 * call, no IAM change). The key goes to stdout of the child only; it is never logged or written to disk.
 */
export async function mintWithAwsGenerator(
	region: string,
	timeoutMs = MINT_TIMEOUT_MS,
): Promise<string> {
	// Nothing from the launch folder may reach the minter (review 2026-12-04, H17/H18): it runs in a private
	// temp folder, uv ignores every uv.toml/pyproject (--no-config) and Python runs isolated (-I: no cwd on
	// sys.path, no PYTHON* env), so a cloned repo can't swap the generator or its package index.
	const proc = Bun.spawn(
		[
			"uv",
			"run",
			"--quiet",
			"--no-config",
			"--no-project",
			"--with",
			"aws-bedrock-token-generator==1.1.0",
			"python",
			"-I",
			"-c",
			"import sys\nfrom aws_bedrock_token_generator import provide_token\nsys.stdout.write(provide_token(region=sys.argv[1]))",
			region,
		],
		{
			cwd: mintDir(),
			stdout: "pipe",
			stderr: "pipe",
			env: { ...mintEnv(process.env), AWS_REGION: region },
		},
	);
	// A hung uv (cache lock, slow index, SSO prompt) must not stall every request that needs a key (H12).
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		proc.kill();
	}, timeoutMs);
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]).finally(() => clearTimeout(timer));
	if (timedOut)
		throw new Error(
			`could not mint a Bedrock API key: the AWS key generator did not finish in ${timeoutMs / 1000} s`,
		);
	const token = out.trim();
	if (code !== 0 || !token.startsWith("bedrock-api-key-")) {
		// stderr from botocore names the problem (no credentials, bad profile); it never contains the key.
		const why = err.trim().split("\n").pop()?.slice(0, 200) || `exit ${code}`;
		throw new Error(`could not mint a Bedrock API key from your AWS CLI login (${why})`);
	}
	return token;
}

export class BedrockToken {
	private token = "";
	private mintedAt = 0;
	private inflight: Promise<string> | null = null;
	constructor(private readonly mint: () => Promise<string>) {}

	/** The current key, minted on first use and again when it nears expiry (or when `force`d after a 401). */
	async get(force = false): Promise<string> {
		if (!force && this.token && Date.now() - this.mintedAt < TOKEN_MAX_AGE_MS) return this.token;
		if (!this.inflight)
			this.inflight = this.mint()
				.then((t) => {
					this.token = t;
					this.mintedAt = Date.now();
					return t;
				})
				.finally(() => {
					this.inflight = null;
				});
		return this.inflight;
	}

	/** For redaction only. */
	get current(): string {
		return this.token;
	}
}

/**
 * Mantle serves most open-weight models on `/v1`, but OpenAI, xAI and Google models on `/openai/v1`
 * (live 2026-12-04: grok/gemma "isn't supported on this route" on /v1; GPT 200 only on /openai/v1).
 * A model that answers the other way once is remembered for the session.
 */
export class BedrockRoutes {
	private readonly learned = new Map<string, string>();
	prefix(model: string): string {
		return this.learned.get(model) ?? (/^(openai|xai|google)\./.test(model) ? "/openai/v1" : "/v1");
	}
	other(model: string): string {
		return this.prefix(model) === "/v1" ? "/openai/v1" : "/v1";
	}
	learn(model: string, prefix: string): void {
		this.learned.set(model, prefix);
	}

	/**
	 * Request parameters a model has refused ("Unsupported parameter: 'max_tokens' is not supported with this model").
	 * GPT-5.6/6 on Bedrock want `max_completion_tokens` (live 2026-12-04); anything else refused is dropped.
	 */
	private readonly refused = new Map<string, Set<string>>();
	shape(model: string, body: Record<string, unknown>): Record<string, unknown> {
		const out = { ...body };
		const refused =
			this.refused.get(model) ?? new Set(/^openai\.gpt-(?!oss)/.test(model) ? ["max_tokens"] : []);
		for (const p of refused) {
			if (!(p in out)) continue;
			if (p === "max_tokens") out.max_completion_tokens = out.max_tokens;
			delete out[p];
		}
		return out;
	}
	/** Remember a refused parameter; false when it isn't one we can do without (or was already known — no loops). */
	learnRefused(model: string, param: string): boolean {
		if (!ADJUSTABLE.has(param)) return false;
		const set =
			this.refused.get(model) ?? new Set(/^openai\.gpt-(?!oss)/.test(model) ? ["max_tokens"] : []);
		if (set.has(param)) return false;
		set.add(param);
		this.refused.set(model, set);
		return true;
	}
}

const ADJUSTABLE = new Set([
	"max_tokens",
	"temperature",
	"top_p",
	"stop",
	"stream_options",
	"tool_choice",
	"prompt_cache_key",
	"include",
	"service_tier",
	"max_output_tokens",
]);

/** The parameter named in an upstream "unsupported parameter" 400, or null. */
export function refusedParam(reason: string): string | null {
	const m =
		/Unsupported parameter:\s*'([a-z_]+)'/i.exec(reason) ??
		/'([a-z_]+)' is not supported with this model/i.exec(reason);
	return m?.[1] ?? null;
}

/** "isn't supported on this route" / "does not support" — the signal to try the other prefix. */
export function isWrongRoute(status: number, reason: string): boolean {
	return (
		(status === 400 || status === 404) &&
		/support(ed)? on this route|not supported on this route|does not support the/i.test(reason)
	);
}

export interface Tally {
	calls: number;
	input: number;
	cached: number;
	output: number;
}

/** Tokens spent this session, per model — the launcher prints it on exit so the AWS bill is never a surprise. */
export class BedrockTally {
	readonly byModel = new Map<string, Tally>();
	add(model: string, u: { input: number; cached: number; output: number }): void {
		const t = this.byModel.get(model) ?? { calls: 0, input: 0, cached: 0, output: 0 };
		t.calls++;
		t.input += u.input;
		t.cached += u.cached;
		t.output += u.output;
		this.byModel.set(model, t);
	}
	get empty(): boolean {
		return this.byModel.size === 0;
	}
	text(): string {
		const parts = [...this.byModel.entries()].map(
			([m, t]) =>
				`${m}: ${t.calls} call${t.calls === 1 ? "" : "s"}, ${t.input} in (${t.cached} cached), ${t.output} out`,
		);
		return `Bedrock this session (metered to AWS) — ${parts.join(" · ")}`;
	}
	json(): Record<string, Tally> {
		return Object.fromEntries(this.byModel);
	}
}
