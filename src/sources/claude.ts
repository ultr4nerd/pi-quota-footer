import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAX_LIMITS } from "../cache.ts";
import { type Limit, type NoSource, QuotaError, type Snapshot, type Source } from "../types.ts";
import {
	HOUR,
	assertHeaderSafe,
	hashId,
	clampPct,
	decimal,
	epochSecondsToMs,
	finite,
	firstGrapheme,
	getJson,
	isoToMs,
	origin,
	plain,
	plausibleReset,
} from "../util.ts";

export const CLAUDE_ORIGIN = "https://api.anthropic.com";
const USAGE_URL = `${CLAUDE_ORIGIN}/api/oauth/usage`;
const SESSION_MS = 5 * HOUR;
const WEEK_MS = 168 * HOUR;

/** Cheap synchronous check: pi's Claude subscription login, talking directly to the first-party API. */
export function claudeEligible(ctx: ExtensionContext): boolean {
	const m = ctx.model;
	return !!m && m.provider === "anthropic" && !!ctx.modelRegistry.isUsingOAuth?.(m) && origin(m.baseUrl) === CLAUDE_ORIGIN;
}

export async function claudeSource(ctx: ExtensionContext): Promise<Source | NoSource> {
	if (!claudeEligible(ctx)) return { reason: "Claude: not signed in with a Claude subscription, or using a custom endpoint." };
	const auth: any = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model!);
	if (!auth?.ok) return { reason: "Claude: could not resolve the subscription login." };
	if (auth.baseUrl && origin(auth.baseUrl) !== CLAUDE_ORIGIN) return { reason: "Claude: custom endpoint, usage not queried." };
	// pi's OAuth access token (never a configured header override).
	const token: unknown = auth.apiKey;
	if (typeof token !== "string" || !token.startsWith("sk-ant-oat")) return { reason: "Claude: not a subscription (OAuth) token." };
	return {
		brand: "claude",
		key: "claude",
		fetch: async (signal, startedAt) => {
			assertHeaderSafe(token);
			const data = await getJson(USAGE_URL, { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }, signal);
			return parseClaudeUsage(data, startedAt);
		},
	};
}

/** Stable, collision-resistant id for a per-model weekly window. */
const scopeId = (name: string) => `weekly:${name.toLowerCase().replace(/[^a-z0-9]+/g, "_").slice(0, 24)}-${hashId(name.normalize("NFC"))}`;

function scoped(name: string, used: number, resetAt: number | null, now: number): Limit {
	const label = name.slice(0, 40);
	return { id: scopeId(name), label, short: firstGrapheme(label), scoped: true, left: clampPct(100 - used), resetAt: plausibleReset(resetAt, now), windowMs: WEEK_MS, obsAt: now };
}

/**
 * Parse the OAuth usage payload. Throws `bad_payload` unless at least one usable window is
 * found, so callers keep their previous data.
 */
export function parseClaudeUsage(data: unknown, now: number): Snapshot {
	const d = data as any;
	const limits: Limit[] = [];
	if (Array.isArray(d?.limits)) {
		for (const l of d.limits) {
			const used = finite(l?.percent_precise) ?? finite(l?.percent);
			if (used === null) continue;
			const model = typeof l.scope?.model?.display_name === "string" ? plain(l.scope.model.display_name).trim() : "";
			const resetAt = plausibleReset(isoToMs(l.resets_at), now);
			if (model) limits.push(scoped(model, used, resetAt, now));
			else if (l.kind === "session" || l.group === "session") {
				limits.push({ id: "session", label: "5h", short: "5h", scoped: false, left: clampPct(100 - used), resetAt, windowMs: SESSION_MS, obsAt: now });
			} else if (l.group === "weekly") {
				limits.push({ id: "weekly", label: "7d", short: "7d", scoped: false, left: clampPct(100 - used), resetAt, windowMs: WEEK_MS, obsAt: now });
			}
		}
	} else if (d && typeof d === "object") {
		// Older shape: five_hour / seven_day / seven_day_<model>.
		const win = (k: string) => (d[k] && typeof d[k] === "object" ? finite(d[k].utilization) : null);
		const reset = (k: string) => plausibleReset(isoToMs(d[k]?.resets_at), now);
		const s = win("five_hour");
		if (s !== null) limits.push({ id: "session", label: "5h", short: "5h", scoped: false, left: clampPct(100 - s), resetAt: reset("five_hour"), windowMs: SESSION_MS, obsAt: now });
		const w = win("seven_day");
		if (w !== null) limits.push({ id: "weekly", label: "7d", short: "7d", scoped: false, left: clampPct(100 - w), resetAt: reset("seven_day"), windowMs: WEEK_MS, obsAt: now });
		for (const [k, name] of [
			["seven_day_opus", "Opus"],
			["seven_day_sonnet", "Sonnet"],
		] as const) {
			const u = win(k);
			if (u !== null) limits.push(scoped(name, u, reset(k), now));
		}
	}
	if (!limits.length) throw new QuotaError("bad_payload");
	const seen = new Set<string>();
	const unique = limits.filter((l) => !seen.has(l.id) && seen.add(l.id));
	return { brand: "claude", limits: unique.slice(0, MAX_LIMITS) };
}

/** 5h/7d windows from `anthropic-ratelimit-unified-*` response headers. */
export function claudeFromHeaders(headers: Record<string, unknown>, now: number): Limit[] {
	const h: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers ?? {})) h[k.toLowerCase()] = String(v);
	const out: Limit[] = [];
	for (const [name, id, label, ms] of [
		["5h", "session", "5h", SESSION_MS],
		["7d", "weekly", "7d", WEEK_MS],
	] as const) {
		const util = decimal(h[`anthropic-ratelimit-unified-${name}-utilization`]);
		if (util === null || util < 0 || util > 2) continue;
		out.push({
			id,
			label,
			short: label,
			scoped: false,
			left: clampPct(100 - util * 100),
			resetAt: plausibleReset(epochSecondsToMs(h[`anthropic-ratelimit-unified-${name}-reset`]), now),
			windowMs: ms,
			obsAt: now,
		});
	}
	return out;
}
