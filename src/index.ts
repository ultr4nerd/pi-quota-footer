/**
 * pi-quota-footer: a footer showing subscription quota (Claude, ChatGPT) with pace markers,
 * plus model and context-window usage. See README.md.
 */
import { type ExtensionAPI, type ExtensionContext, type ReadonlyFooterDataProvider, getAgentDir } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { type CacheEntry, SharedCache } from "./cache.ts";
import { painterFor } from "./palette.ts";
import { renderFooter, renderHeader } from "./render.ts";
import { type FooterSettings, SETTINGS_KEY, resolveSettings } from "./settings.ts";
import { chatgptSource } from "./sources/chatgpt.ts";
import { claudeEligible, claudeFromHeaders, claudeSource } from "./sources/claude.ts";
import { type Brand, ERROR_TEXT, type ErrorCode, type NoSource, QuotaError, type Snapshot, type Source, errorCode } from "./types.ts";
import { MAX_RETRY_AFTER_MS, MINUTE, SKEW_MS, countdown, mergeEndpoint, mergePassive, plain, shortenHome } from "./util.ts";

/** Minimum time between usage requests per account, across all pi processes. */
const INTERVAL_MS: Record<Brand, number> = { claude: 15 * MINUTE, chatgpt: 5 * MINUTE };
const MAX_BACKOFF_MS = 60 * MINUTE;
/** Claim slot length: at most one process can start a request per key per slot. */
const SLOT_MS = MINUTE;
const AUTH_TIMEOUT_MS = 10_000;
const RECHECK_MS = 5_000;
const WIDGET_KEY = "quota-footer-header";

function readGlobalSettings(): unknown {
	try {
		const text = readFileSync(join(getAgentDir(), "settings.json"), "utf8").replace(/^\uFEFF/, "");
		return JSON.parse(text)?.[SETTINGS_KEY];
	} catch {
		return undefined;
	}
}

/** A stored time is only trusted if it is not in the future (beyond clock skew). */
const sane = (t: number | undefined, now: number) => (t !== undefined && t <= now + SKEW_MS ? t : 0);

/** When the next request for this entry may start. */
function nextAllowed(e: CacheEntry | undefined, brand: Brand, now: number): number {
	if (!e) return 0;
	const interval = INTERVAL_MS[brand];
	let next = sane(e.attemptAt, now) + interval;
	if (e.failCount && e.failAt) next = Math.max(next, sane(e.failAt, now) + Math.min(MAX_BACKOFF_MS, interval * 2 ** (e.failCount - 1)));
	if (e.retryAt && e.retryAt <= now + MAX_RETRY_AFTER_MS + SKEW_MS) next = Math.max(next, e.retryAt);
	return next;
}

function withTimeout<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
	return new Promise((resolve) => {
		const t = setTimeout(() => resolve(fallback), ms);
		p.then(
			(v) => (clearTimeout(t), resolve(v)),
			() => (clearTimeout(t), resolve(fallback)),
		);
	});
}

export default function quotaFooter(pi: ExtensionAPI) {
	const cache = new SharedCache(join(getAgentDir(), "cache", "quota-footer"));

	let settings: FooterSettings = resolveSettings(undefined, undefined);
	let ctxRef: ExtensionContext | undefined;
	let owned = false; // our footer is installed and live
	let gen = 0; // bumped on teardown: late work from an older generation is dropped
	let selRev = 0; // bumped on model changes: late work for an older selection is dropped
	let timer: ReturnType<typeof setInterval> | undefined;
	let recheck: ReturnType<typeof setTimeout> | undefined;
	let inflight: { ac: AbortController; key: string } | undefined;
	let running = false;
	let runningSel = -1;
	let pending = false;

	let activeKey = ""; // cache key of the selected subscription ("" = none)
	let activeBrand: Brand | null = null;
	let activeProvider: string | undefined;
	let snap: Snapshot | null = null;
	let noData = false;
	let staleAll = false;
	let lastError: ErrorCode | undefined;
	let lastReason = "No model selected yet.";

	let footerId = 0;
	let shuttingDown = false;
	let requestRender: (() => void) | undefined;
	let footerData: ReadonlyFooterDataProvider | undefined;

	function loadSettings() {
		settings = resolveSettings((pi.getSettings() as Record<string, unknown>)[SETTINGS_KEY], readGlobalSettings());
	}

	function stopWork() {
		gen++;
		inflight?.ac.abort();
		inflight = undefined;
		if (timer) clearInterval(timer);
		if (recheck) clearTimeout(recheck);
		timer = recheck = undefined;
	}

	/** Re-read the shared cache shortly, to pick up another pi window's result. */
	function recheckSoon() {
		if (recheck) return;
		const myGen = gen;
		recheck = setTimeout(() => {
			recheck = undefined;
			if (myGen === gen) void refresh();
		}, RECHECK_MS);
	}

	function setActive(key: string, brand: Brand | null) {
		if (key === activeKey) return;
		activeKey = key;
		activeBrand = brand;
		snap = null;
		noData = false;
		staleAll = false;
		lastError = undefined;
	}

	function modelName(ctx: ExtensionContext): string {
		const m = ctx.model;
		return plain(m?.name || m?.id || "no model").replace(/^Claude\s+/i, "");
	}

	function installUI(ctx: ExtensionContext) {
		if (settings.showPathLine) {
			ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
				invalidate() {},
				render(width: number): string[] {
					if (!owned) return [];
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

		// Bump before installing: pi may dispose the previous footer before calling this factory.
		const myId = ++footerId;
		ctx.ui.setFooter((tui, theme, data) => {
			owned = true;
			footerData = data;
			requestRender = () => tui.requestRender();
			const unsub = data.onBranchChange(() => tui.requestRender());
			return {
				dispose() {
					unsub();
					// Replacing our own footer (e.g. on /reload) must not stop the new one.
					if (myId !== footerId) return;
					owned = false;
					requestRender = undefined;
					footerData = undefined;
					stopWork();
					// Replaced by another extension: remove our header line too. (Not during
					// shutdown/reload, where the next instance may already own that widget key.)
					if (!shuttingDown) {
						try {
							ctx.ui.setWidget(WIDGET_KEY, undefined);
						} catch {
							/* UI already gone */
						}
					}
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
								staleAll,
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
		const provider = ctx.model?.provider;
		let p: Promise<Source | NoSource>;
		if (provider === "anthropic") p = claudeSource(ctx);
		else if (provider === "openai" || provider === "openai-codex") p = chatgptSource(ctx, settings);
		else return { reason: provider ? `No subscription usage for provider "${plain(provider)}".` : "No model selected." };
		return withTimeout(p, AUTH_TIMEOUT_MS, { reason: "Could not resolve the login in time." });
	}

	/** Coalesced: at most one refresh runs per process; triggers during a run cause one rerun. */
	async function refresh() {
		// A run for an older selection is not waited for: its results are discarded anyway.
		if (running && runningSel === selRev) {
			pending = true;
			return;
		}
		running = true;
		const mySel = (runningSel = selRev);
		try {
			do {
				pending = false;
				await refreshOnce();
			} while (pending && owned && mySel === selRev);
		} finally {
			if (runningSel === mySel) running = false;
		}
	}

	async function refreshOnce() {
		const ctx = ctxRef;
		if (!ctx || ctx.mode !== "tui" || !owned) return;
		const myGen = gen;
		const mySel = selRev;
		const current = () => myGen === gen && mySel === selRev && owned;

		const source = await resolveSource(ctx);
		if (!current()) return;
		if (!("key" in source)) {
			lastReason = source.reason;
			setActive("", null);
			inflight?.ac.abort();
			return requestRender?.();
		}
		lastReason = "";
		setActive(source.key, source.brand);
		activeProvider = ctx.model?.provider;
		if (inflight && inflight.key !== source.key) {
			inflight.ac.abort(); // previous account's request
			inflight = undefined;
		}
		const key = source.key;
		const brand = source.brand;
		const now = Date.now();

		const entry = cache.read(key, now);
		if (entry?.snap) snap = entry.snap;
		lastError = source.expired ?? entry?.error;
		staleAll = !!source.expired || entry?.error === "codex_login_expired" || entry?.error === "login_expired";
		noData = !snap?.limits.length && !!lastError;
		requestRender?.();

		if (source.expired || inflight) return;
		if (now < nextAllowed(entry, brand, now)) {
			// Another window started a request moments ago and hasn't finished: check back soon.
			const pendingElsewhere = !!entry?.attemptAt && entry.attemptAt > (entry.fullAt ?? 0) && entry.attemptAt > (entry.failAt ?? 0) && now - entry.attemptAt < SLOT_MS;
			if (pendingElsewhere) recheckSoon();
			return;
		}
		// Win this slot's polling turn; exactly one pi process can.
		if (!cache.claim(key, Math.floor(now / SLOT_MS))) {
			recheckSoon(); // another window is fetching
			return;
		}
		// Re-check after winning: a window may have just started a request in the previous slot.
		if (now < nextAllowed(cache.read(key, now), brand, now)) return;
		const attemptId = randomUUID();
		cache.update(key, (prev) => ({ snap: null, ...prev, attemptAt: now, attemptId }), now);

		const ac = new AbortController();
		inflight = { ac, key };
		let fetched: Snapshot | undefined;
		let failure: QuotaError | undefined;
		try {
			fetched = await source.fetch(ac.signal, now);
		} catch (err) {
			failure = err instanceof QuotaError ? err : new QuotaError(errorCode(err));
		} finally {
			if (inflight?.ac === ac) inflight = undefined;
		}
		if (myGen !== gen || ac.signal.aborted) return; // torn down or switched accounts

		const stored = cache.update(key, (prev) => {
			const base: CacheEntry = { ...prev, snap: prev?.snap ?? null };
			if (fetched) {
				const merged = { ...base, snap: mergeEndpoint(fetched, base.snap), fullAt: Date.now() };
				// A newer attempt's error/backoff stays; only the latest attempt resets it.
				return prev?.attemptId !== attemptId ? merged : { ...merged, failCount: 0, failAt: undefined, retryAt: undefined, error: undefined };
			}
			// Only the latest attempt may record a failure (a newer one may have succeeded meanwhile).
			if (prev?.attemptId !== attemptId) return base;
			return {
				...base,
				failCount: Math.min(10, (prev?.failCount ?? 0) + 1),
				failAt: Date.now(),
				retryAt: failure?.retryAfterMs ? Date.now() + failure.retryAfterMs : undefined,
				error: failure?.code ?? "network",
			};
		});
		if (!current() || activeKey !== key) return; // data is cached for later, not shown now

		snap = stored.snap ?? snap;
		lastError = stored.error;
		staleAll = lastError === "codex_login_expired" || lastError === "login_expired";
		noData = !snap?.limits.length && !!lastError;
		requestRender?.();
	}

	// First-party Claude responses carry 5h/7d usage in their headers: keep the footer current for free.
	pi.on("after_provider_response", (event, ctx) => {
		if (!owned || ctx.mode !== "tui" || activeKey !== "claude" || !claudeEligible(ctx)) return;
		const now = Date.now();
		const updates = claudeFromHeaders(event.headers as Record<string, unknown>, now);
		if (!updates.length) return;
		const stored = cache.update("claude", (prev) => ({ ...prev, snap: mergePassive(prev?.snap ?? null, "claude", updates, now) }), now);
		if (activeKey === "claude" && stored.snap) {
			snap = stored.snap;
			noData = false;
			requestRender?.();
		}
	});

	pi.on("session_start", async (_event, ctx) => {
		ctxRef = ctx;
		shuttingDown = false;
		if (ctx.mode !== "tui") return;
		stopWork();
		selRev++;
		loadSettings();
		installUI(ctx);
		void refresh();
		let tick = 0;
		timer = setInterval(() => {
			if (!owned) return;
			tick++;
			if (tick % 5 === 0) void refresh(); // checks the shared cache; fetches only when due
			else requestRender?.(); // countdowns and pace markers move every minute
		}, MINUTE);
	});
	pi.on("model_select", async (_event, ctx) => {
		ctxRef = ctx;
		if (!owned) return;
		selRev++;
		// Hide the previous subscription's numbers right away if the new model can't share them.
		// Same provider usually means the same login; a different provider may be another account.
		if (ctx.model?.provider !== activeProvider) {
			setActive("", null);
			requestRender?.();
		}
		void refresh();
	});
	pi.on("turn_end", async () => {
		if (owned) requestRender?.();
	});
	pi.on("agent_settled", async (_event, ctx) => {
		ctxRef = ctx;
		if (owned) void refresh();
	});
	pi.on("session_shutdown", async () => {
		shuttingDown = true;
		owned = false;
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
				lines.push(`Source: ${activeBrand === "claude" ? "Claude" : "ChatGPT"}`);
				for (const l of snap?.limits ?? []) {
					const age = Math.max(0, Math.round((now - l.obsAt) / MINUTE));
					const cd = countdown(l.resetAt, now);
					lines.push(`  ${plain(l.label)}: ${Math.floor(l.left)}% left${cd ? `, resets in ${cd}` : ""} (updated ${age}m ago)`);
				}
				if (!snap?.limits.length) lines.push("  No data yet.");
				const entry = cache.read(activeKey);
				if (entry?.fullAt) lines.push(`Last usage request: ${Math.max(0, Math.round((now - entry.fullAt) / MINUTE))}m ago`);
				if (lastError) {
					const wait = activeBrand ? nextAllowed(entry, activeBrand, now) - now : 0;
					lines.push(`Last error: ${ERROR_TEXT[lastError]}${wait > 0 ? ` Next try in ~${Math.ceil(wait / MINUTE)}m.` : ""}`);
				}
				if (cache.broken) lines.push("The cache directory is not writable; this pi window polls on its own.");
			}
			lines.push(`Codex fallback: ${settings.codexFallback ? "on" : "off"} · palette: ${settings.palette}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
