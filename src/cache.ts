import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { ErrorCode, Limit, Snapshot } from "./types.ts";
import { ERROR_TEXT } from "./types.ts";
import { MAX_WINDOW_MS, SKEW_MS, finite } from "./util.ts";

/**
 * Per-account cache shared by every pi process.
 *
 * - Data: one small JSON file per key, replaced atomically (unique temp file + rename). Writers
 *   merge per window by observation time, so a lost race only drops data that is older or will
 *   be re-observed shortly.
 * - Polling turns: a process may only poll after exclusively creating a claim file named after
 *   the current time slot (`O_EXCL`). Claims never need to be broken or released: the next slot
 *   is a different file. Nothing blocks the UI thread.
 *
 * Holds usage numbers, labels, timestamps and coordination data only, never credentials.
 */
export interface CacheEntry {
	snap: Snapshot | null;
	/** Last request attempt (success or failure) and its id. */
	attemptAt?: number;
	attemptId?: string;
	/** Last successful request. */
	fullAt?: number;
	/** Consecutive failures and the last one's time. */
	failCount?: number;
	failAt?: number;
	/** Server-requested retry time (Retry-After). */
	retryAt?: number;
	error?: ErrorCode;
}

export const MAX_LIMITS = 12;
const MAX_FILE_BYTES = 64 * 1024;
const ERROR_CODES = new Set(Object.keys(ERROR_TEXT));
const CLAIM_TTL_MS = 60 * 60_000;

function validLimit(l: any, now: number): Limit | null {
	if (!l || typeof l !== "object") return null;
	const left = finite(l.left);
	const obsAt = finite(l.obsAt);
	if (typeof l.id !== "string" || typeof l.label !== "string" || typeof l.short !== "string" || typeof l.scoped !== "boolean") return null;
	if (left === null || left < 0 || left > 100 || obsAt === null || obsAt > now + SKEW_MS) return null;
	const resetAt = l.resetAt === null ? null : finite(l.resetAt);
	const windowMs = l.windowMs === null ? null : finite(l.windowMs);
	if (l.resetAt !== null && resetAt === null) return null;
	if (l.windowMs !== null && (windowMs === null || windowMs <= 0 || windowMs > MAX_WINDOW_MS)) return null;
	return { id: l.id.slice(0, 80), label: l.label.slice(0, 40), short: l.short.slice(0, 16), scoped: l.scoped, left, resetAt, windowMs, obsAt };
}

export function validEntry(e: any, now: number): CacheEntry {
	const num = (v: unknown) => finite(v) ?? undefined;
	const s = e?.snap;
	const snap: Snapshot | null =
		s && (s.brand === "claude" || s.brand === "chatgpt") && Array.isArray(s.limits)
			? {
					brand: s.brand,
					limits: s.limits
						.slice(0, MAX_LIMITS)
						.map((l: unknown) => validLimit(l, now))
						.filter((l: Limit | null): l is Limit => !!l),
					extra: typeof s.extra === "string" ? s.extra.slice(0, 40) : undefined,
				}
			: null;
	return {
		snap,
		attemptAt: num(e?.attemptAt),
		attemptId: typeof e?.attemptId === "string" ? e.attemptId.slice(0, 64) : undefined,
		fullAt: num(e?.fullAt),
		failCount: num(e?.failCount),
		failAt: num(e?.failAt),
		retryAt: num(e?.retryAt),
		error: ERROR_CODES.has(e?.error) ? e.error : undefined,
	};
}

const safeKey = (key: string) => key.replace(/[^a-z0-9-]/gi, "_");

export class SharedCache {
	private readonly dir: string;
	/** In-memory fallback per key when the directory is not writable. */
	private readonly memory = new Map<string, CacheEntry>();
	/** True after a write failed; then this process coordinates only with itself. */
	broken = false;

	constructor(dir: string) {
		this.dir = dir;
	}

	private file(key: string): string {
		return join(this.dir, `${safeKey(key)}.json`);
	}

	read(key: string, now = Date.now()): CacheEntry | undefined {
		if (this.broken) return this.memory.get(key);
		try {
			const file = this.file(key);
			const st = lstatSync(file);
			if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
			return validEntry(JSON.parse(readFileSync(file, "utf8")), now);
		} catch {
			return undefined;
		}
	}

	/** Read, modify, and atomically replace one entry. Never throws; falls back to memory. */
	update(key: string, fn: (prev: CacheEntry | undefined) => CacheEntry, now = Date.now()): CacheEntry {
		const next = validEntry(fn(this.read(key, now)), now); // what we store is what we can read back
		this.memory.set(key, next);
		if (this.broken) return next;
		const tmp = join(this.dir, `.${randomUUID()}.tmp`);
		try {
			mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			const fd = openSync(tmp, "wx", 0o600);
			try {
				writeSync(fd, JSON.stringify(next));
			} finally {
				closeSync(fd);
			}
			renameSync(tmp, this.file(key));
		} catch {
			this.broken = true;
		} finally {
			try {
				rmSync(tmp, { force: true });
			} catch {
				/* nothing to clean up */
			}
		}
		return next;
	}

	/**
	 * Try to win the polling turn for `key` in time slot `slot`. Exactly one process can win a
	 * given slot. In memory-only mode, always succeeds (the caller enforces its own timing).
	 */
	claim(key: string, slot: number): boolean {
		if (this.broken) return true;
		const name = `${safeKey(key)}.${slot}.claim`;
		try {
			mkdirSync(this.dir, { recursive: true, mode: 0o700 });
			closeSync(openSync(join(this.dir, name), "wx", 0o600));
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
			this.broken = true;
			return true;
		}
		// Best-effort cleanup of claims created over an hour ago (far beyond any clock skew,
		// so no process can still be competing for those slots).
		try {
			const cutoff = Date.now() - CLAIM_TTL_MS;
			for (const f of readdirSync(this.dir)) {
				if (!f.endsWith(".claim") || f === name) continue;
				const p = join(this.dir, f);
				if (lstatSync(p).mtimeMs < cutoff) rmSync(p, { force: true });
			}
		} catch {
			/* ignore */
		}
		return true;
	}
}
