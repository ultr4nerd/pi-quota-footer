export type Brand = "claude" | "chatgpt";

/** One quota window, e.g. the 5-hour session, the weekly limit, or a per-model weekly limit. */
export interface Limit {
	/** Stable identity used for merging, e.g. "session", "weekly", "weekly:fable", "w18000". */
	id: string;
	/** Display label: "5h", "7d", or a model name for per-model limits. */
	label: string;
	/** Compact label for narrow terminals. */
	short: string;
	/** True for per-model limits (a weekly limit that only applies to one model). */
	scoped: boolean;
	/** Percent of the quota remaining, 0..100. */
	left: number;
	/** When the window resets, epoch ms. */
	resetAt: number | null;
	/** Window length in ms, used for the pace marker. */
	windowMs: number | null;
	/** When this window was observed, epoch ms. */
	obsAt: number;
}

export interface Snapshot {
	brand: Brand;
	limits: Limit[];
	/** Short extra note, e.g. "2 resets" (ChatGPT limit-reset credits). */
	extra?: string;
}

/** A resolved, eligible subscription source for the active model. */
export interface Source {
	brand: Brand;
	/** Cache key: brand plus an opaque account hash when available. Never contains credentials. */
	key: string;
	/** `startedAt` is used as the observation time of the fetched windows. */
	fetch: (signal: AbortSignal, startedAt: number) => Promise<Snapshot>;
	/** Set when the login used for usage is known to be expired: show cached data as stale. */
	expired?: ErrorCode;
}

/** Why no source is available (shown by /quota-footer). */
export interface NoSource {
	reason: string;
}

/** Error codes. Only these (never raw exception text) are stored or displayed. */
export type ErrorCode =
	| "rate_limited"
	| "unauthorized"
	| "server"
	| "http"
	| "timeout"
	| "network"
	| "bad_payload"
	| "bad_credentials"
	| "login_expired"
	| "codex_login_expired";

export const ERROR_TEXT: Record<ErrorCode, string> = {
	rate_limited: "Rate limited by the provider.",
	unauthorized: "The provider rejected the login.",
	server: "The provider returned a server error.",
	http: "Unexpected HTTP status from the provider.",
	timeout: "The request timed out.",
	network: "Network error.",
	bad_payload: "Unrecognized usage response; keeping the last good data.",
	bad_credentials: "The login has an unexpected format.",
	login_expired: "The login has expired.",
	codex_login_expired: "The Codex CLI login has expired; use Codex once to refresh it.",
};

export class QuotaError extends Error {
	readonly code: ErrorCode;
	readonly retryAfterMs: number | null;
	constructor(code: ErrorCode, retryAfterMs: number | null = null) {
		super(code);
		this.code = code;
		this.retryAfterMs = retryAfterMs;
	}
}

export function errorCode(err: unknown): ErrorCode {
	if (err instanceof QuotaError) return err.code;
	const name = (err as { name?: unknown } | null)?.name;
	if (name === "TimeoutError" || name === "AbortError") return "timeout";
	return "network";
}

export function httpError(status: number, retryAfterMs: number | null): QuotaError {
	if (status === 429) return new QuotaError("rate_limited", retryAfterMs);
	if (status === 401 || status === 403) return new QuotaError("unauthorized", retryAfterMs);
	if (status >= 500) return new QuotaError("server", retryAfterMs);
	return new QuotaError("http", retryAfterMs);
}
