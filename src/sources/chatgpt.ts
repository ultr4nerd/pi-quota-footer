import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Limit, NoSource, Snapshot, Source } from "../types.ts";
import { clampPct, epochSecondsToMs, finite, getJson, hashId, jwtPayload, origin } from "../util.ts";

const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const MODEL_ORIGINS = new Set(["https://api.openai.com", "https://chatgpt.com"]);
const AUTH_CLAIM = "https://api.openai.com/auth";

interface Credentials {
	token: string;
	accountId: string;
	fromCodex: boolean;
}

/**
 * Read the Codex CLI login (opt-in). Read-only: never written or refreshed here, and the token
 * is only ever sent to chatgpt.com.
 */
function codexLogin(): Credentials | null {
	let tokens: any;
	try {
		const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
		tokens = JSON.parse(readFileSync(join(codexHome, "auth.json"), "utf8"))?.tokens;
	} catch {
		return null;
	}
	const token = typeof tokens?.access_token === "string" ? tokens.access_token : undefined;
	const accountId = typeof tokens?.account_id === "string" ? tokens.account_id : jwtPayload(token)[AUTH_CLAIM]?.chatgpt_account_id;
	return token && typeof accountId === "string" && accountId ? { token, accountId, fromCodex: true } : null;
}

export async function chatgptSource(ctx: ExtensionContext, opts: { codexFallback: boolean }): Promise<Source | NoSource> {
	const model = ctx.model;
	if (!model || (model.provider !== "openai" && model.provider !== "openai-codex")) return { reason: "ChatGPT: not an OpenAI model." };
	if (!MODEL_ORIGINS.has(origin(model.baseUrl) ?? "")) return { reason: "ChatGPT: custom endpoint, usage not queried." };
	const auth: any = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	const piToken: unknown = auth?.ok ? auth.apiKey : undefined;
	if (typeof piToken !== "string" || !piToken) return { reason: "ChatGPT: no login." };
	if (piToken.startsWith("sk-")) return { reason: "ChatGPT: API key (no subscription usage)." };
	if (auth.baseUrl && !MODEL_ORIGINS.has(origin(auth.baseUrl) ?? "")) return { reason: "ChatGPT: custom endpoint, usage not queried." };

	let creds: Credentials | null = null;
	const piAccount = jwtPayload(piToken)[AUTH_CLAIM]?.chatgpt_account_id;
	if (typeof piAccount === "string" && piAccount) creds = { token: piToken, accountId: piAccount, fromCodex: false };
	else if (opts.codexFallback) creds = codexLogin();
	else {
		return {
			reason:
				"ChatGPT: pi's ChatGPT sign-in cannot read subscription usage. Set quotaFooter.codexFallback " +
				"to true in ~/.pi/agent/settings.json to use the Codex CLI login instead (see README).",
		};
	}
	if (!creds) return { reason: "ChatGPT: codexFallback is on, but no Codex CLI login was found (run `codex login`)." };

	const { token, accountId, fromCodex } = creds;
	return {
		brand: "chatgpt",
		key: `chatgpt:${hashId(accountId)}`,
		fetch: async (signal) => {
			const exp = finite(jwtPayload(token).exp);
			if (exp !== null && exp * 1000 < Date.now()) {
				throw new Error(fromCodex ? "Codex CLI login expired; use Codex once to refresh it." : "ChatGPT login expired.");
			}
			const data = await getJson(USAGE_URL, { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": accountId }, signal);
			return parseChatGptUsage(data, Date.now());
		},
	};
}

/** Parse wham/usage. Throws on unrecognized shapes so callers keep previous data. */
export function parseChatGptUsage(data: unknown, now: number): Snapshot {
	const d = data as any;
	if (!d || typeof d !== "object" || !("rate_limit" in d)) throw new Error("unrecognized ChatGPT usage payload");
	const rl = d.rate_limit ?? {};
	const limits: Limit[] = [];
	for (const w of [rl.primary_window, rl.secondary_window]) {
		const used = finite(w?.used_percent);
		if (used === null) continue;
		const secs = finite(w.limit_window_seconds);
		const label = secs === 18000 ? "5h" : secs === 604800 ? "7d" : secs && secs > 0 ? `${Math.round(secs / 3600)}h` : "?";
		const after = finite(w.reset_after_seconds);
		const resetAt = epochSecondsToMs(w.reset_at) ?? (after !== null && after >= 0 ? now + after * 1000 : null);
		limits.push({ label, short: label, scoped: false, left: clampPct(100 - used), resetAt, windowMs: secs && secs > 0 ? secs * 1000 : null, obsAt: now });
	}
	const resets = finite(d.rate_limit_reset_credits?.available_count);
	return { brand: "chatgpt", limits, extra: resets && resets > 0 ? `${resets} reset${resets === 1 ? "" : "s"}` : undefined };
}
