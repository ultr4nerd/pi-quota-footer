import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Limit, Snapshot } from "./types.ts";
import { finite } from "./util.ts";

/**
 * Cache shared by every pi instance so several windows don't poll the same account.
 * Holds usage metadata only, never credentials.
 */
export interface CacheEntry {
	snap: Snapshot | null;
	/** Last successful endpoint fetch. */
	fullAt?: number;
	failAt?: number;
	backoffMs?: number;
	/** Server-requested retry time (Retry-After). */
	retryAt?: number;
	/** Another instance is fetching until this time. */
	leaseUntil?: number;
	leaseBy?: string;
	/** Last error message (no secrets), for /quota-footer. */
	lastError?: string;
}

function validLimit(l: any): l is Limit {
	return (
		!!l &&
		typeof l.label === "string" &&
		typeof l.short === "string" &&
		typeof l.scoped === "boolean" &&
		finite(l.left) !== null &&
		finite(l.obsAt) !== null &&
		(l.resetAt === null || finite(l.resetAt) !== null) &&
		(l.windowMs === null || finite(l.windowMs) !== null)
	);
}

function validEntry(e: any): CacheEntry | null {
	if (!e || typeof e !== "object") return null;
	const s = e.snap;
	const snap: Snapshot | null =
		s && (s.brand === "claude" || s.brand === "chatgpt") && Array.isArray(s.limits)
			? { brand: s.brand, limits: s.limits.filter(validLimit), extra: typeof s.extra === "string" ? s.extra : undefined }
			: null;
	const num = (v: unknown) => finite(v) ?? undefined;
	return {
		snap,
		fullAt: num(e.fullAt),
		failAt: num(e.failAt),
		backoffMs: num(e.backoffMs),
		retryAt: num(e.retryAt),
		leaseUntil: num(e.leaseUntil),
		leaseBy: typeof e.leaseBy === "string" ? e.leaseBy : undefined,
		lastError: typeof e.lastError === "string" ? e.lastError.slice(0, 200) : undefined,
	};
}

export class SharedCache {
	private readonly file: string;
	constructor(file: string) {
		this.file = file;
	}

	readAll(): Record<string, CacheEntry> {
		try {
			const raw = JSON.parse(readFileSync(this.file, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
			const out: Record<string, CacheEntry> = {};
			for (const [k, v] of Object.entries(raw)) {
				const e = validEntry(v);
				if (e) out[k] = e;
			}
			return out;
		} catch {
			return {};
		}
	}

	read(key: string): CacheEntry | undefined {
		return this.readAll()[key];
	}

	/** Read-modify-write one entry; re-reads right before writing to preserve other keys. */
	update(key: string, fn: (prev: CacheEntry | undefined) => CacheEntry): CacheEntry | undefined {
		try {
			const all = this.readAll();
			const next = fn(all[key]);
			all[key] = next;
			mkdirSync(dirname(this.file), { recursive: true });
			const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`;
			writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
			renameSync(tmp, this.file);
			return next;
		} catch {
			return undefined; // best effort
		}
	}
}
