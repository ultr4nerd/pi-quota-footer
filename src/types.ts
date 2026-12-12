export type Brand = "claude" | "chatgpt";

/** One quota window, e.g. the 5-hour session, the weekly limit, or a per-model weekly limit. */
export interface Limit {
	/** Display label: "5h", "7d", or a model name for per-model limits. */
	label: string;
	/** Compact label for narrow terminals. */
	short: string;
	/** True for per-model limits (e.g. a weekly limit that only applies to one model). */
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
	fetch: (signal: AbortSignal) => Promise<Snapshot>;
}

/** Why no source is available (shown by /quota-footer). */
export interface NoSource {
	reason: string;
}

export class HttpError extends Error {
	readonly status: number;
	readonly retryAfterMs: number | null;
	constructor(status: number, retryAfterMs: number | null) {
		super(`HTTP ${status}`);
		this.status = status;
		this.retryAfterMs = retryAfterMs;
	}
}
