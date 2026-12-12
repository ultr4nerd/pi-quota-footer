/**
 * pi-quota-footer: a footer showing subscription quota (Claude, ChatGPT) with pace markers,
 * plus model and context-window usage. See README.md.
 */
import { type ExtensionAPI, type ExtensionContext, type ReadonlyFooterDataProvider, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { SharedCache } from "./cache.ts";
import { painterFor } from "./palette.ts";
import { renderFooter, renderHeader } from "./render.ts";
import { type FooterSettings, SETTINGS_KEY, resolveSettings } from "./settings.ts";
import { chatgptSource } from "./sources/chatgpt.ts";
import { claudeEligible, claudeFromHeaders, claudeSource } from "./sources/claude.ts";
import { type Brand, HttpError, type NoSource, type Snapshot, type Source } from "./types.ts";
import { MINUTE, countdown, mergeEndpoint, mergePassive, shortenHome } from "./util.ts";

/** Per-instance floor between attempts; also the first backoff step. */
const MIN_GAP_MS = 2 * MINUTE;
/** Claude's response headers already carry 5h/7d, so its usage endpoint is polled rarely. */
const ENDPOINT_GAP_MS: Record<Brand, number> = { claude: 15 * MINUTE, chatgpt: 5 * MINUTE };
const MAX_BACKOFF_MS = 30 * MINUTE;
const LEASE_MS = 30_000;
const RECHECK_MS = 5_000;
const WIDGET_KEY = "quota-footer-header";

function readGlobalSettings(): unknown {
	try {
		return JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"))?.[SETTINGS_KEY];
	} catch {
		return undefined;
	}
}

export default function quotaFooter(pi: ExtensionAPI) {
	const cache = new SharedCache(join(getAgentDir(), "cache", "quota-footer.json"));
	const instanceId = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

	let settings: FooterSettings = resolveSettings(undefined, undefined);
	let ctxRef: ExtensionContext | undefined;
	let gen = 0; // bumped on shutdown/dispose; late async work from an older generation is dropped
	let timer: ReturnType<typeof setInterval> | undefined;
	let recheck: ReturnType<typeof setTimeout> | undefined;
	let inflight: AbortController | undefined;
	let lastAttempt = 0;
	let activeKey = ""; // cache key of the selected subscription ("" = none)
	let snap: Snapshot | null = null;
	let noData = false;
	let lastReason = "No model selected yet.";
	let footerId = 0;
	let requestRender: (() => void) | undefined;
	let footerData: ReadonlyFooterDataProvider | undefined;

	function loadSettings() {
		settings = resolveSettings((pi.getSettings() as Record<string, unknown>)[SETTINGS_KEY], readGlobalSettings());
	}

	function stopWork() {
		gen++;
		inflight?.abort();
		inflight = undefined;
		if (timer) clearInterval(timer);
		if (recheck) clearTimeout(recheck);
		timer = recheck = undefined;
	}

	function recheckSoon(myGen: number) {
		if (recheck) return;
		recheck = setTimeout(() => {
			recheck = undefined;
			if (myGen === gen) void refresh();
		}, RECHECK_MS);
	}

	function modelName(ctx: ExtensionContext): string {
		const m = ctx.model;
		return (m?.name || m?.id || "no model").replace(/^Claude\s+/i, "");
	}

	function installUI(ctx: ExtensionContext) {
		if (settings.showPathLine) {
			ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
				invalidate() {},
				render(width: number): string[] {
					const statuses = [...(footerData?.getExtensionStatuses() ?? new Map<string, string>()).values()];
					return [
						renderHeader(
							width,
							{ cwd: shortenHome(ctx.cwd, homedir(), sep), session: pi.getSessionName?.(), statuses, branch: footerData?.getGitBranch() },
							painterFor(theme, settings.palette),
						),
					];
				},
			}));
		} else {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
		}

		ctx.ui.setFooter((tui, theme, data) => {
			const myId = ++footerId;
			footerData = data;
			requestRender = () => tui.requestRender();
			const unsub = data.onBranchChange(() => tui.requestRender());
			return {
				dispose() {
					unsub();
					// An older footer of ours being replaced must not stop the current one.
					if (myId !== footerId) return;
					requestRender = undefined;
					footerData = undefined;
					stopWork();
				},
				invalidate() {},
				render(width: number): string[] {
					const usage = ctx.getContextUsage();
					return [
						renderFooter(
							width,
							{
								snap: activeKey ? snap : null,
								noData: !!activeKey && noData,
								modelName: modelName(ctx),
								contextPercent: usage ? usage.percent : undefined,
								settings,
								now: Date.now(),
							},
							painterFor(theme, settings.palette),
						),
					];
				},
			};
		});
	}

	async function resolveSource(ctx: ExtensionContext): Promise<Source | NoSource> {
		try {
			const provider = ctx.model?.provider;
			if (provider === "anthropic") return await claudeSource(ctx);
			if (provider === "openai" || provider === "openai-codex") return await chatgptSource(ctx, settings);
			return { reason: provider ? `No subscription usage for provider "${provider}".` : "No model selected." };
		} catch {
			return { reason: "Could not resolve credentials." };
		}
	}

	async function refresh() {
		const ctx = ctxRef;
		if (!ctx || ctx.mode !== "tui") return;
		const myGen = gen;
		const source = await resolveSource(ctx);
		if (myGen !== gen) return;
		if (!("key" in source)) {
			lastReason = source.reason;
			activeKey = "";
			snap = null;
			noData = false;
			return requestRender?.();
		}
		lastReason = "";
		if (source.key !== activeKey) {
			activeKey = source.key; // switched subscription/account: drop the previous numbers
			snap = null;
			noData = false;
			lastAttempt = 0;
		}
		const key = source.key;
		const now = Date.now();
		const cached = cache.read(key);
		if (cached?.snap) snap = cached.snap;

		const due = now - (cached?.fullAt ?? 0) >= ENDPOINT_GAP_MS[source.brand];
		const backingOff = !!cached?.failAt && !!cached.backoffMs && now - cached.failAt < cached.backoffMs;
		const waitRetry = !!cached?.retryAt && now < cached.retryAt;
		const leased = !!cached?.leaseUntil && cached.leaseUntil > now && cached.leaseBy !== instanceId;
		if ((backingOff || waitRetry) && !snap) noData = true;
		if (leased && due) recheckSoon(myGen); // another window is fetching; pick up its result
		if (!due || backingOff || waitRetry || leased || inflight || now - lastAttempt < MIN_GAP_MS) return requestRender?.();

		// Claim a short lease so other pi windows don't poll at the same time.
		cache.update(key, (prev) => ({ snap: null, ...prev, leaseUntil: now + LEASE_MS, leaseBy: instanceId }));
		if (cache.read(key)?.leaseBy !== instanceId) {
			recheckSoon(myGen);
			return requestRender?.();
		}
		lastAttempt = now;
		const ac = new AbortController();
		inflight = ac;
		try {
			const fetched = await source.fetch(ac.signal);
			if (myGen !== gen) return;
			const entry = cache.update(key, (prev) => ({ snap: mergeEndpoint(fetched, prev?.snap ?? null), fullAt: Date.now() }));
			if (activeKey === key) {
				snap = entry?.snap ?? fetched;
				noData = false;
			}
		} catch (err) {
			if (myGen !== gen || ac.signal.aborted) return;
			const retryAfter = err instanceof HttpError ? err.retryAfterMs : null;
			const message = err instanceof Error ? err.message : "request failed";
			cache.update(key, (prev) => {
				const base = Math.min(MAX_BACKOFF_MS, prev?.backoffMs ? prev.backoffMs * 2 : MIN_GAP_MS);
				return {
					snap: prev?.snap ?? null, // never borrow another selection's data
					fullAt: prev?.fullAt,
					failAt: Date.now(),
					backoffMs: Math.round(base * (0.8 + Math.random() * 0.4)), // jitter
					retryAt: retryAfter ? Date.now() + retryAfter : undefined,
					lastError: message,
				};
			});
			if (activeKey === key && !snap) noData = true;
		} finally {
			if (inflight === ac) inflight = undefined;
		}
		requestRender?.();
	}

	// Every first-party Claude response carries 5h/7d usage: keep the footer current for free.
	pi.on("after_provider_response", (event, ctx) => {
		if (!claudeEligible(ctx)) return;
		const updates = claudeFromHeaders(event.headers as Record<string, unknown>, Date.now());
		if (!updates.length) return;
		const entry = cache.update("claude", (prev) => ({ ...prev, snap: mergePassive(prev?.snap ?? null, "claude", updates) }));
		if (activeKey === "claude" && entry?.snap) {
			snap = entry.snap;
			noData = false;
			requestRender?.();
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		if (ctx.mode !== "tui") return;
		stopWork();
		loadSettings();
		installUI(ctx);
		void refresh();
		let tick = 0;
		timer = setInterval(() => {
			tick++;
			if (tick % 5 === 0) void refresh(); // reads the shared cache; fetches only when due
			else requestRender?.(); // countdowns and pace markers move every minute
		}, MINUTE);
	});
	pi.on("model_select", async (_event, ctx) => {
		ctxRef = ctx;
		void refresh();
	});
	pi.on("turn_end", async () => requestRender?.());
	pi.on("agent_settled", async (_event, ctx) => {
		ctxRef = ctx;
		void refresh();
	});
	pi.on("session_shutdown", async () => {
		stopWork();
		ctxRef = undefined;
	});

	pi.registerCommand("quota-footer", {
		description: "Show subscription usage status and why it may be missing",
		handler: async (_args, ctx) => {
			const now = Date.now();
			const lines: string[] = [];
			if (!activeKey) {
				lines.push(lastReason || "No subscription source for the current model.");
			} else {
				const entry = cache.read(activeKey);
				lines.push(`Source: ${activeKey.split(":")[0]}`);
				for (const l of snap?.limits ?? []) {
					const age = Math.round((now - l.obsAt) / MINUTE);
					const cd = countdown(l.resetAt, now);
					lines.push(`  ${l.label}: ${Math.floor(l.left)}% left${cd ? `, resets in ${cd}` : ""} (updated ${age}m ago)`);
				}
				if (!snap?.limits.length) lines.push("  No data yet.");
				if (entry?.fullAt) lines.push(`Usage endpoint: last success ${Math.round((now - entry.fullAt) / MINUTE)}m ago`);
				if (entry?.failAt && entry.lastError) {
					const wait = Math.max(entry.failAt + (entry.backoffMs ?? 0), entry.retryAt ?? 0) - now;
					lines.push(`Last error: ${entry.lastError}${wait > 0 ? ` (retrying in ~${Math.ceil(wait / MINUTE)}m)` : ""}`);
				}
			}
			lines.push(`Codex fallback: ${settings.codexFallback ? "on" : "off"} · palette: ${settings.palette}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
