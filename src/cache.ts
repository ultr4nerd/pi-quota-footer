import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { ErrorCode, Limit, Snapshot } from "./types.ts";
import { ERROR_TEXT } from "./types.ts";
import { MAX_WINDOW_MS, SKEW_MS, finite } from "./util.ts";

/**
 * Per-account cache shared by every pi process, so several windows don't poll the same account.
 * One small JSON file per key; every read-modify-write runs under an exclusive lock file.
 * Holds usage numbers, labels, timestamps and coordination data only, never credentials.
 */
export interface CacheEntry {
	snap: Snapshot | null;
	/** Last request attempt (success or failure). Enforces the polling interval across processes. */
	attemptAt?: number;
	/** Last successful request. */
	fullAt?: number;
	/** Consecutive failures and the last one's time. */
	failCount?: number;
	failAt?: number;
	/** Server-requested retry time (Retry-After). */
	retryAt?: number;
	error?: ErrorCode;
	/** A process is fetching until `leaseUntil`; only the holder of `leaseToken` may release it. */
	leaseUntil?: number;
	leaseToken?: string;
}

const MAX_FILE_BYTES = 64 * 1024;
const MAX_LIMITS = 12;
const LOCK_STALE_MS = 3_000;
const LOCK_WAIT_MS = 250;

const ERROR_CODES = new Set(Object.keys(ERROR_TEXT));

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
	return {
		id: l.id.slice(0, 80),
		label: l.label.slice(0, 80),
		short: l.short.slice(0, 16),
		scoped: l.scoped,
		left,
		resetAt,
		windowMs,
		obsAt,
	};
}

function validEntry(e: any, now: number): CacheEntry {
	const num = (v: unknown) => finite(v) ?? undefined;
	const s = e?.snap;
	const snap: Snapshot | null =
		s && (s.brand === "claude" || s.brand === "chatgpt") && Array.isArray(s.limits)
			? {
					brand: s.brand,
					limits: s.limits.slice(0, MAX_LIMITS).map((l: unknown) => validLimit(l, now)).filter((l: Limit | null): l is Limit => !!l),
					extra: typeof s.extra === "string" ? s.extra.slice(0, 40) : undefined,
				}
			: null;
	return {
		snap,
		attemptAt: num(e?.attemptAt),
		fullAt: num(e?.fullAt),
		failCount: num(e?.failCount),
		failAt: num(e?.failAt),
		retryAt: num(e?.retryAt),
		error: ERROR_CODES.has(e?.error) ? e.error : undefined,
		leaseUntil: num(e?.leaseUntil),
		leaseToken: typeof e?.leaseToken === "string" ? e.leaseToken.slice(0, 64) : undefined,
	};
}

function sleepSync(ms: number) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class SharedCache {
	private readonly dir: string;
	constructor(dir: string) {
		this.dir = dir;
	}

	private file(key: string): string {
		return join(this.dir, `${key.replace(/[^a-z0-9-]/gi, "_")}.json`);
	}

	read(key: string, now = Date.now()): CacheEntry | undefined {
		const file = this.file(key);
		try {
			const st = lstatSync(file);
			if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
			return validEntry(JSON.parse(readFileSync(file, "utf8")), now);
		} catch {
			return undefined;
		}
	}

	private lock(file: string): (() => void) | null {
		const lockFile = `${file}.lock`;
		const deadline = Date.now() + LOCK_WAIT_MS;
		for (;;) {
			try {
				closeSync(openSync(lockFile, "wx", 0o600));
				return () => rmSync(lockFile, { force: true });
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
				try {
					if (Date.now() - statSync(lockFile).mtimeMs > LOCK_STALE_MS) rmSync(lockFile, { force: true });
				} catch {
					/* raced with the holder */
				}
				if (Date.now() > deadline) return null;
				sleepSync(5);
			}
		}
	}

	/**
	 * Exclusive read-modify-write of one key. `fn` may return undefined to leave the entry as is.
	 * Returns the stored entry, or throws if the cache directory is not usable.
	 */
	transact(key: string, fn: (prev: CacheEntry | undefined) => CacheEntry | undefined, now = Date.now()): CacheEntry | undefined {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const file = this.file(key);
		const release = this.lock(file);
		if (!release) throw new Error("cache busy");
		try {
			const prev = this.read(key, now);
			const next = fn(prev);
			if (!next) return prev;
			const tmp = join(this.dir, `.${randomUUID()}.tmp`);
			try {
				const fd = openSync(tmp, "wx", 0o600);
				try {
					writeSync(fd, JSON.stringify(next));
				} finally {
					closeSync(fd);
				}
				renameSync(tmp, file);
			} finally {
				rmSync(tmp, { force: true });
			}
			return next;
		} finally {
			release();
		}
	}
}
