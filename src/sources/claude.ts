import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Limit, NoSource, Snapshot, Source } from "../types.ts";
import { HOUR, clampPct, epochSecondsToMs, finite, getJson, isoToMs, origin, plain } from "../util.ts";

export const CLAUDE_ORIGIN = "https://api.anthropic.com";
const USAGE_URL = `${CLAUDE_ORIGIN}/api/oauth/usage`;
const WINDOW_MS: Record<string, number> = { session: 5 * HOUR, weekly: 168 * HOUR };

/** Eligible only for pi's Claude subscription login talking directly to the first-party API. */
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
	return { brand: "claude", key: "claude", fetch: (signal) => fetchClaude(token, signal) };
}

async function fetchClaude(token: string, signal: AbortSignal): Promise<Snapshot> {
	const data = await getJson(USAGE_URL, { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" }, signal);
	return parseClaudeUsage(data, Date.now());
}

/** Parse the OAuth usage payload. Throws on unrecognized shapes so callers keep previous data. */
export function parseClaudeUsage(data: unknown, now: number): Snapshot {
	const d = data as any;
	const limits: Limit[] = [];
	if (Array.isArray(d?.limits)) {
		for (const l of d.limits) {
			const used = finite(l?.percent_precise) ?? finite(l?.percent);
			if (used === null) continue;
			const model = typeof l.scope?.model?.display_name === "string" ? plain(l.scope.model.display_name).trim() : "";
			const label = l.kind === "session" ? "5h" : model ? model : l.group === "weekly" ? "7d" : plain(String(l.kind ?? "?"));
			limits.push({
				label,
				short: model ? label.charAt(0) : label,
				scoped: !!model,
				left: clampPct(100 - used),
				resetAt: isoToMs(l.resets_at),
				windowMs: WINDOW_MS[l.group] ?? null,
				obsAt: now,
			});
		}
	} else if (d && typeof d === "object" && ("five_hour" in d || "seven_day" in d)) {
		for (const [k, label, ms] of [
			["five_hour", "5h", 5 * HOUR],
			["seven_day", "7d", 168 * HOUR],
		] as const) {
			const used = finite(d[k]?.utilization);
			if (used === null) continue;
			limits.push({ label, short: label, scoped: false, left: clampPct(100 - used), resetAt: isoToMs(d[k].resets_at), windowMs: ms, obsAt: now });
		}
	} else {
		throw new Error("unrecognized Claude usage payload");
	}
	return { brand: "claude", limits };
}

/** 5h/7d windows from `anthropic-ratelimit-unified-*` response headers (sent with every response). */
export function claudeFromHeaders(headers: Record<string, unknown>, now: number): Limit[] {
	const h: Record<string, string> = {};
	for (const [k, v] of Object.entries(headers ?? {})) h[k.toLowerCase()] = String(v).trim();
	const out: Limit[] = [];
	for (const [name, ms] of [
		["5h", 5 * HOUR],
		["7d", 168 * HOUR],
	] as const) {
		const raw = h[`anthropic-ratelimit-unified-${name}-utilization`];
		if (!raw) continue;
		const util = Number(raw);
		if (!Number.isFinite(util) || util < 0 || util > 2) continue;
		out.push({
			label: name,
			short: name,
			scoped: false,
			left: clampPct(100 - util * 100),
			resetAt: epochSecondsToMs(h[`anthropic-ratelimit-unified-${name}-reset`]),
			windowMs: ms,
			obsAt: now,
		});
	}
	return out;
}
