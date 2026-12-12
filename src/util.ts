import { createHash } from "node:crypto";
import { type Limit, QuotaError, type Snapshot, httpError } from "./types.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** A window not observed for this long is shown as stale. */
export const STALE_MS = 30 * MINUTE;
/** Tolerated clock skew between pi processes / stored timestamps. */
export const SKEW_MS = 5 * MINUTE;
/** Longest plausible quota window and reset horizon. */
export const MAX_WINDOW_MS = 60 * DAY;

/** Clamp to 0..100 and drop binary floating-point noise (e.g. 100 - 0.55 * 100 = 44.999…). */
export const clampPct = (n: number): number => Math.max(0, Math.min(100, Math.round(n * 1e6) / 1e6));

export const finite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Opaque, non-reversible id for cache keys. */
export const hashId = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 12);

/** Strict decimal number from a string or number (no hex, exponents or blanks). */
export function decimal(v: unknown): number | null {
	if (typeof v === "number") return Number.isFinite(v) ? v : null;
	if (typeof v !== "string" || !/^\s*-?\d+(\.\d+)?\s*$/.test(v)) return null;
	return Number(v);
}

/** Epoch seconds in a plausible range → epoch ms. */
export function epochSecondsToMs(v: unknown): number | null {
	const n = decimal(v);
	return n !== null && n > 1e9 && n < 1e11 ? n * 1000 : null;
}

export function isoToMs(v: unknown): number | null {
	const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
	return Number.isFinite(t) ? t : null;
}

/** Drop reset times that are absurd relative to `now`. */
export function plausibleReset(t: number | null, now: number): number | null {
	return t !== null && t > now - DAY && t < now + MAX_WINDOW_MS ? t : null;
}

/** Positive window length up to MAX_WINDOW_MS, else null. */
export function plausibleWindow(ms: number | null): number | null {
	return ms !== null && ms > 0 && ms <= MAX_WINDOW_MS ? ms : null;
}

export function origin(url: string | undefined): string | null {
	try {
		return url ? new URL(url).origin : null;
	} catch {
		return null;
	}
}

/** Decode a JWT payload without verifying it (only used to read non-secret claims). */
export function jwtPayload(token: string | undefined): Record<string, any> {
	try {
		const payload = JSON.parse(Buffer.from(token?.split(".")[1] ?? "", "base64url").toString("utf8"));
		return payload && typeof payload === "object" ? payload : {};
	} catch {
		return {};
	}
}

const MAX_TEXT = 120;

/** Plain single-line text: strips escape sequences and C0/C1 control characters. */
export function plain(s: string): string {
	return s
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[\]PX^_][^\x07\x1b]*(\x07|\x1b\\)?/g, "")
		.replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
		.slice(0, MAX_TEXT * 2);
}

/**
 * Extension status text: keeps SGR styling only, drops other escapes and controls, and ends
 * with a full reset so its styling cannot bleed into what follows.
 */
export function statusText(s: string): string {
	const cleaned = s
		.replace(/\x1b(?!\[[0-9;]*m)/g, "")
		.replace(/[\x00-\x08\x0a-\x1a\x1c-\x1f\x7f-\x9f]+/g, " ")
		.replace(/\t/g, " ");
	return /\x1b\[/.test(cleaned) ? `${cleaned}\x1b[0m` : cleaned;
}

/** First grapheme (for compact labels), safe for emoji and combining marks. */
export function firstGrapheme(s: string): string {
	for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)) return segment;
	return "";
}

export function shortenHome(path: string, home: string, sep: string): string {
	if (!home) return path;
	if (path === home) return "~";
	return path.startsWith(home + sep) ? "~" + path.slice(home.length) : path;
}

/** "42m", "3h05m", "1d7h" (rounded down). Empty when unknown or already passed. */
export function countdown(resetAt: number | null, now: number): string {
	if (!resetAt) return "";
	const ms = resetAt - now;
	if (ms <= 0) return "";
	const m = Math.floor(ms / MINUTE);
	if (m < 60) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h${String(m % 60).padStart(2, "0")}m`;
	return `${Math.floor(h / 24)}d${h % 24}h`;
}

/** Stale: observed STALE_MS or more ago, observed "in the future", or its reset already passed. */
export function isStale(l: Limit, now: number): boolean {
	return now - l.obsAt >= STALE_MS || l.obsAt > now + SKEW_MS || (l.resetAt !== null && l.resetAt <= now);
}

/**
 * Pace marker: index of the bar cell where the fill would be if the quota were used evenly
 * over the window (i.e. the share of time left). Fill past it = ahead of pace.
 */
export function paceCell(l: Limit, cells: number, now: number): number | null {
	if (!l.resetAt || !l.windowMs || l.windowMs <= 0 || cells <= 0 || l.resetAt <= now) return null;
	const timeLeft = Math.max(0, Math.min(1, (l.resetAt - now) / l.windowMs));
	return Math.max(0, Math.min(cells - 1, Math.round(timeLeft * cells) - 1));
}

/** Usage level by % left: 0 ≥30, 1 ≥20, 2 ≥10, 3 <10. */
export function usageLevel(left: number): 0 | 1 | 2 | 3 {
	return left >= 30 ? 0 : left >= 20 ? 1 : left >= 10 ? 2 : 3;
}

/** Context level by % used: 0 <70, 1 <85, 2 <95, 3 ≥95. */
export function contextLevel(pct: number): 0 | 1 | 2 | 3 {
	return pct >= 95 ? 3 : pct >= 85 ? 2 : pct >= 70 ? 1 : 0;
}

/**
 * Endpoint results decide which windows exist. A window observed (e.g. from response headers)
 * after the endpoint request started keeps its numbers, and is kept even if the endpoint
 * response omits it.
 */
export function mergeEndpoint(fetched: Snapshot, prev: Snapshot | null): Snapshot {
	const startedAt = Math.min(...fetched.limits.map((l) => l.obsAt));
	const byId = new Map((prev?.limits ?? []).map((l) => [l.id, l]));
	const limits = fetched.limits.map((l) => {
		const old = byId.get(l.id);
		return old && old.obsAt > l.obsAt ? { ...l, left: old.left, resetAt: old.resetAt ?? l.resetAt, obsAt: old.obsAt } : l;
	});
	const ids = new Set(limits.map((l) => l.id));
	for (const old of prev?.limits ?? []) if (!ids.has(old.id) && old.obsAt > startedAt) limits.push(old);
	return { ...fetched, limits };
}

/**
 * Passive updates (response headers) only touch the windows they carry, never overwrite newer
 * data, and keep a still-valid reset time when the update has none.
 */
export function mergePassive(prev: Snapshot | null, brand: Snapshot["brand"], updates: Limit[], now: number): Snapshot {
	const limits = [...(prev?.limits ?? [])];
	for (const u of updates) {
		const i = limits.findIndex((l) => l.id === u.id);
		if (i >= 0) {
			const old = limits[i];
			if (old.obsAt > u.obsAt) continue;
			const resetAt = u.resetAt ?? (old.resetAt !== null && old.resetAt > now ? old.resetAt : null);
			limits[i] = { ...old, left: u.left, resetAt, windowMs: u.windowMs ?? old.windowMs, obsAt: u.obsAt };
		} else {
			limits.splice(u.id === "session" ? 0 : Math.min(1, limits.length), 0, u);
		}
	}
	return { brand, limits, extra: prev?.extra };
}

/** Longest Retry-After honored (longer values are capped to this). */
export const MAX_RETRY_AFTER_MS = 6 * HOUR;

export function parseRetryAfter(v: string | null, now = Date.now()): number | null {
	if (!v) return null;
	const secs = decimal(v);
	const ms = secs !== null ? secs * 1000 : Date.parse(v) - now;
	return Number.isFinite(ms) && ms >= 0 ? Math.min(ms, MAX_RETRY_AFTER_MS) : null;
}

/** Header values must be visible ASCII; otherwise fetch() would throw with the value in its message. */
export function assertHeaderSafe(...values: string[]): void {
	for (const v of values) if (!/^[\x21-\x7e]+$/.test(v)) throw new QuotaError("bad_credentials");
}

const MAX_BODY_BYTES = 256 * 1024;

/** GET JSON without following redirects (credentials must never reach another origin). */
export async function getJson(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
	const res = await fetch(url, {
		headers: { Accept: "application/json", ...headers },
		redirect: "error",
		signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
	});
	if (!res.ok) {
		await res.body?.cancel().catch(() => {});
		throw httpError(res.status, parseRetryAfter(res.headers.get("retry-after")));
	}
	// Read with a hard byte limit; cancel the stream on overflow.
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = res.body?.getReader();
	if (reader) {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_BODY_BYTES) {
				await reader.cancel().catch(() => {});
				throw new QuotaError("bad_payload");
			}
			chunks.push(value);
		}
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		throw new QuotaError("bad_payload");
	}
}
