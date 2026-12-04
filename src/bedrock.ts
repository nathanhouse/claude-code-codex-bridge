// HAL-ID: #HAL-20261204-1505-NH-BR
// Description: AWS Bedrock (mantle) upstream for the bridge — short-term API key minted locally from the AWS CLI login, route choice per model, and a per-session token tally.

/** Bedrock short-term keys live at most 12 h; mint a fresh one well before that. */
const TOKEN_MAX_AGE_MS = 11 * 60 * 60 * 1000;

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
export async function mintWithAwsGenerator(region: string): Promise<string> {
	const proc = Bun.spawn(
		[
			"uv",
			"run",
			"--quiet",
			"--no-project",
			"--with",
			"aws-bedrock-token-generator==1.1.0",
			"python",
			"-c",
			"import sys\nfrom aws_bedrock_token_generator import provide_token\nsys.stdout.write(provide_token(region=sys.argv[1]))",
			region,
		],
		{ stdout: "pipe", stderr: "pipe", env: { ...process.env, AWS_REGION: region } },
	);
	const [out, err, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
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
		const refused = this.refused.get(model) ?? new Set(/^openai\.gpt-(?!oss)/.test(model) ? ["max_tokens"] : []);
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
		const set = this.refused.get(model) ?? new Set(/^openai\.gpt-(?!oss)/.test(model) ? ["max_tokens"] : []);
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
]);

/** The parameter named in an upstream "unsupported parameter" 400, or null. */
export function refusedParam(reason: string): string | null {
	const m = /Unsupported parameter:\s*'([a-z_]+)'/i.exec(reason) ?? /'([a-z_]+)' is not supported with this model/i.exec(reason);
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
