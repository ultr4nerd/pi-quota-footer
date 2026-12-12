import { createHash } from "node:crypto";
import { HttpError, type Limit, type Snapshot } from "./types.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

/** Show a window as stale if it was not observed for this long. */
export const STALE_MS = 30 * MINUTE;

export const clampPct = (n: number): number => Math.max(0, Math.min(100, n));

export const finite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Opaque, non-reversible id for cache keys. */
export const hashId = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 12);

/** Epoch seconds in a plausible range → epoch ms. */
export function epochSecondsToMs(v: unknown): number | null {
	const n = typeof v === "string" && v.trim() ? Number(v) : finite(v);
	return n !== null && Number.isFinite(n) && n > 1e9 && n < 1e11 ? n * 1000 : null;
}

export function isoToMs(v: unknown): number | null {
	const t = typeof v === "string" ? Date.parse(v) : Number.NaN;
	return Number.isFinite(t) ? t : null;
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

/** Plain single-line text: strips escape sequences and control characters. */
export function plain(s: string): string {
	return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b[\]PX^_][^\x07\x1b]*(\x07|\x1b\\)?/g, "").replace(/[\x00-\x1f\x7f]+/g, " ");
}

/** Extension status text: keeps SGR styling, drops other escapes, controls and newlines. */
export function statusText(s: string): string {
	return s
		.replace(/\x1b(?!\[[0-9;]*m)/g, "")
		.replace(/[\x00-\x08\x0a-\x1a\x1c-\x1f\x7f]+/g, " ")
		.replace(/\t/g, " ");
}

export function shortenHome(path: string, home: string, sep: string): string {
	if (!home) return path;
	if (path === home) return "~";
	return path.startsWith(home + sep) ? "~" + path.slice(home.length) : path;
}

/** "42m", "3h05m", "1d7h". Empty when unknown or already passed. */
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

/** A window is stale if not observed recently or if its reset already passed. */
export function isStale(l: Limit, now: number): boolean {
	return now - l.obsAt > STALE_MS || (l.resetAt !== null && l.resetAt <= now);
}

/**
 * Pace marker: index of the bar cell where the fill would be if the quota were used evenly
 * over the window (i.e. the share of time left). Fill past it = ahead of pace.
 */
export function paceCell(l: Limit, cells: number, now: number): number | null {
	if (!l.resetAt || !l.windowMs || cells <= 0 || l.resetAt <= now) return null;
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

/** Endpoint results decide which windows exist; newer passive observations win per window. */
export function mergeEndpoint(fetched: Snapshot, prev: Snapshot | null): Snapshot {
	const byLabel = new Map((prev?.limits ?? []).map((l) => [l.label, l]));
	return {
		...fetched,
		limits: fetched.limits.map((l) => {
			const old = byLabel.get(l.label);
			return old && old.obsAt > l.obsAt ? { ...l, ...old, scoped: l.scoped, short: l.short } : l;
		}),
	};
}

/** Passive updates (response headers) only touch the windows they carry. */
export function mergePassive(prev: Snapshot | null, brand: Snapshot["brand"], updates: Limit[]): Snapshot {
	const limits = [...(prev?.limits ?? [])];
	for (const u of updates) {
		const i = limits.findIndex((l) => l.label === u.label);
		if (i >= 0) {
			if (limits[i].obsAt <= u.obsAt) limits[i] = { ...limits[i], ...u, scoped: limits[i].scoped };
		} else {
			limits.splice(u.label === "5h" ? 0 : Math.min(1, limits.length), 0, u);
		}
	}
	return { brand, limits, extra: prev?.extra };
}

export function parseRetryAfter(v: string | null, now = Date.now()): number | null {
	if (!v) return null;
	const secs = Number(v);
	if (v.trim() !== "" && Number.isFinite(secs) && secs >= 0) return secs * 1000;
	const at = Date.parse(v);
	return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** GET JSON without following redirects (credentials must never reach another origin). */
export async function getJson(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<unknown> {
	const res = await fetch(url, {
		headers: { Accept: "application/json", ...headers },
		redirect: "error",
		signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
	});
	if (!res.ok) throw new HttpError(res.status, parseRetryAfter(res.headers.get("retry-after")));
	return res.json();
}
