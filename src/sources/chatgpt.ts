import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Limit, type NoSource, QuotaError, type Snapshot, type Source } from "../types.ts";
import {
	assertHeaderSafe,
	clampPct,
	epochSecondsToMs,
	finite,
	getJson,
	hashId,
	jwtPayload,
	origin,
	plausibleReset,
	plausibleWindow,
} from "../util.ts";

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

/**
 * Eligible when the active model is an OpenAI model on the first-party API and pi's login is a
 * ChatGPT subscription (not an API key). The usage token is pi's own if it carries a ChatGPT
 * account, otherwise (opt-in) the Codex CLI login.
 */
export async function chatgptSource(ctx: ExtensionContext, opts: { codexFallback: boolean }): Promise<Source | NoSource> {
	const model = ctx.model;
	if (!model || (model.provider !== "openai" && model.provider !== "openai-codex")) return { reason: "ChatGPT: not an OpenAI model." };
	if (!MODEL_ORIGINS.has(origin(model.baseUrl) ?? "")) return { reason: "ChatGPT: custom endpoint, usage not queried." };
	if (!ctx.modelRegistry.isUsingOAuth?.(model)) return { reason: "ChatGPT: not signed in with a ChatGPT subscription." };
	const auth: any = await ctx.modelRegistry.getApiKeyAndHeaders(model);
	const piToken: unknown = auth?.ok ? auth.apiKey : undefined;
	if (typeof piToken !== "string" || !piToken) return { reason: "ChatGPT: no ChatGPT login in pi." };
	if (piToken.startsWith("sk-")) return { reason: "ChatGPT: API key (no subscription usage)." };
	if (auth.baseUrl && !MODEL_ORIGINS.has(origin(auth.baseUrl) ?? "")) return { reason: "ChatGPT: custom endpoint, usage not queried." };

	let creds: Credentials | null = null;
	const piAccount = jwtPayload(piToken)[AUTH_CLAIM]?.chatgpt_account_id;
	// The `openai` provider's direct sign-in can't read usage even when it carries an account,
	// so with the opt-in on, prefer the Codex login there.
	if (model.provider === "openai" && opts.codexFallback) creds = codexLogin();
	if (!creds && typeof piAccount === "string" && piAccount) creds = { token: piToken, accountId: piAccount, fromCodex: false };
	else if (!creds && opts.codexFallback) creds = codexLogin();
	if (!creds && !opts.codexFallback) {
		return {
			reason:
				"ChatGPT: pi's ChatGPT sign-in cannot read subscription usage. Set quotaFooter.codexFallback " +
				"to true in ~/.pi/agent/settings.json to use the Codex CLI login instead (see README).",
		};
	}
	if (!creds) return { reason: "ChatGPT: codexFallback is on, but no Codex CLI login was found (run `codex login`)." };

	const { token, accountId, fromCodex } = creds;
	const exp = finite(jwtPayload(token).exp);
	const expired = exp !== null && exp * 1000 < Date.now();
	return {
		brand: "chatgpt",
		key: `chatgpt-${hashId(accountId)}`,
		expired: expired ? (fromCodex ? "codex_login_expired" : "login_expired") : undefined,
		fetch: async (signal, startedAt) => {
			if (expired) throw new QuotaError(fromCodex ? "codex_login_expired" : "login_expired");
			assertHeaderSafe(token, accountId);
			const data = await getJson(USAGE_URL, { Authorization: `Bearer ${token}`, "ChatGPT-Account-Id": accountId }, signal);
			return parseChatGptUsage(data, startedAt);
		},
	};
}

/** Parse wham/usage. Throws `bad_payload` unless at least one usable window is found. */
export function parseChatGptUsage(data: unknown, now: number): Snapshot {
	const d = data as any;
	const rl = d && typeof d === "object" && d.rate_limit && typeof d.rate_limit === "object" ? d.rate_limit : null;
	const limits: Limit[] = [];
	for (const w of [rl?.primary_window, rl?.secondary_window]) {
		const used = finite(w?.used_percent);
		if (used === null) continue;
		const secs = finite(w.limit_window_seconds);
		const windowMs = plausibleWindow(secs !== null ? secs * 1000 : null);
		const label = secs === 18000 ? "5h" : secs === 604800 ? "7d" : windowMs ? `${Math.round(windowMs / 3_600_000)}h` : "?";
		const after = finite(w.reset_after_seconds);
		const resetAt = plausibleReset(epochSecondsToMs(w.reset_at) ?? (after !== null && after >= 0 ? now + after * 1000 : null), now);
		limits.push({ id: windowMs ? `w${windowMs / 1000}` : `w${limits.length}`, label, short: label, scoped: false, left: clampPct(100 - used), resetAt, windowMs, obsAt: now });
	}
	if (!limits.length) throw new QuotaError("bad_payload");
	const resets = finite(d.rate_limit_reset_credits?.available_count);
	const credits = resets !== null && Number.isInteger(resets) && resets > 0 && resets < 1000 ? resets : 0;
	return { brand: "chatgpt", limits, extra: credits ? `${credits} reset${credits === 1 ? "" : "s"}` : undefined };
}
