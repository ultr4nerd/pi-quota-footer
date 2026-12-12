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
import { MINUTE, SKEW_MS, countdown, mergeEndpoint, mergePassive, plain, shortenHome } from "./util.ts";

/** Minimum time between usage requests per account, across all pi processes. */
const INTERVAL_MS: Record<Brand, number> = { claude: 15 * MINUTE, chatgpt: 5 * MINUTE };
const MAX_BACKOFF_MS = 60 * MINUTE;
const LEASE_MS = 30_000;
const RECHECK_MS = 5_000;
const AUTH_TIMEOUT_MS = 10_000;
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
	if (e.retryAt && e.retryAt <= now + MAX_BACKOFF_MS) next = Math.max(next, e.retryAt);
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
	let inflight: AbortController | undefined;
	let running = false;
	let pending = false;

	let activeKey = ""; // cache key of the selected subscription ("" = none)
	let activeBrand: Brand | null = null;
	let snap: Snapshot | null = null;
	let noData = false;
	let staleAll = false;
	let lastError: ErrorCode | undefined;
	let cacheBroken = false;
	let localAttemptAt = 0; // used when the shared cache is not writable
	let heldLease: { key: string; token: string } | undefined;
	let lastReason = "No model selected yet.";

	let footerId = 0;
	let shuttingDown = false;
	let requestRender: (() => void) | undefined;
	let footerData: ReadonlyFooterDataProvider | undefined;

	function loadSettings() {
		settings = resolveSettings((pi.getSettings() as Record<string, unknown>)[SETTINGS_KEY], readGlobalSettings());
	}

	function releaseLease() {
		const lease = heldLease;
		heldLease = undefined;
		if (!lease) return;
		try {
			cache.transact(lease.key, (prev) => (prev?.leaseToken === lease.token ? { ...prev, leaseUntil: undefined, leaseToken: undefined } : undefined));
		} catch {
			/* the lease expires on its own */
		}
	}

	function stopWork() {
		gen++;
		inflight?.abort();
		inflight = undefined;
		if (timer) clearInterval(timer);
		if (recheck) clearTimeout(recheck);
		timer = recheck = undefined;
		releaseLease();
	}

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
		if (running) {
			pending = true;
			return;
		}
		running = true;
		try {
			do {
				pending = false;
				await refreshOnce();
			} while (pending && owned);
		} finally {
			running = false;
		}
	}

	async function refreshOnce() {
		const ctx = ctxRef;
		if (!ctx || ctx.mode !== "tui" || !owned) return;
		const myGen = gen;
		const mySel = selRev;
		const current = () => myGen === gen && mySel === selRev;

		const source = await resolveSource(ctx);
		if (!current()) return;
		if (!("key" in source)) {
			lastReason = source.reason;
			setActive("", null);
			return requestRender?.();
		}
		lastReason = "";
		setActive(source.key, source.brand);
		const key = source.key;
		const brand = source.brand;
		const now = Date.now();

		// Decide and claim under the cache lock, so only one process fetches per account.
		const token = randomUUID();
		let claimed = false;
		let entry: CacheEntry | undefined;
		try {
			entry = cache.transact(key, (prev) => {
				const leased = !!prev?.leaseUntil && prev.leaseUntil > now && prev.leaseUntil <= now + LEASE_MS + SKEW_MS;
				if (leased || now < nextAllowed(prev, brand, now)) return undefined;
				claimed = true;
				return { snap: null, ...prev, attemptAt: now, leaseUntil: now + LEASE_MS, leaseToken: token };
			});
			cacheBroken = false;
		} catch {
			// Cache unusable: fall back to in-process polling at the same interval.
			cacheBroken = true;
			claimed = now - localAttemptAt >= INTERVAL_MS[brand];
		}
		if (entry?.snap) snap = entry.snap;
		if (entry) {
			lastError = entry.error;
			staleAll = entry.error === "codex_login_expired" || entry.error === "login_expired";
		}
		if (!claimed) {
			if (entry?.leaseUntil && entry.leaseUntil > now && entry.leaseToken !== token) recheckSoon(); // pick up the other process's result
			if (!snap && lastError) noData = true;
			return requestRender?.();
		}

		localAttemptAt = now;
		if (!cacheBroken) heldLease = { key, token };
		const ac = new AbortController();
		inflight = ac;
		let fetched: Snapshot | undefined;
		let failure: QuotaError | undefined;
		try {
			fetched = await source.fetch(ac.signal, now);
		} catch (err) {
			failure = err instanceof QuotaError ? err : new QuotaError(errorCode(err));
		} finally {
			if (inflight === ac) inflight = undefined;
		}
		if (myGen !== gen) return; // torn down: stopWork released the lease
		if (ac.signal.aborted) {
			releaseLease(); // the model changed mid-request; let the next attempt go ahead
			return;
		}

		const commit = (prev: CacheEntry | undefined): CacheEntry => {
			const base: CacheEntry = { ...prev, snap: prev?.snap ?? null };
			if (prev?.leaseToken === token) {
				base.leaseUntil = undefined;
				base.leaseToken = undefined;
			}
			if (fetched) return { ...base, snap: mergeEndpoint(fetched, prev?.snap ?? null), fullAt: Date.now(), failCount: 0, failAt: undefined, retryAt: undefined, error: undefined };
			const code = failure?.code ?? "network";
			return {
				...base,
				failCount: Math.min(10, (prev?.failCount ?? 0) + 1),
				failAt: Date.now(),
				retryAt: failure?.retryAfterMs ? Date.now() + failure.retryAfterMs : undefined,
				error: code,
			};
		};
		let stored: CacheEntry | undefined;
		try {
			stored = cache.transact(key, commit);
		} catch {
			cacheBroken = true;
			stored = commit({ snap });
		}
		if (heldLease?.token === token) heldLease = undefined;
		if (!current()) return; // selection changed meanwhile: data is cached, not shown

		snap = stored?.snap ?? snap;
		lastError = stored?.error;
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
		let stored: CacheEntry | undefined;
		try {
			stored = cache.transact("claude", (prev) => ({ ...prev, snap: mergePassive(prev?.snap ?? null, "claude", updates, now) }));
		} catch {
			stored = { snap: mergePassive(snap, "claude", updates, now) };
		}
		if (activeKey === "claude" && stored?.snap) {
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
		inflight?.abort(); // a fetch for the previous model is no longer relevant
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
				let entry: CacheEntry | undefined;
				try {
					entry = cache.read(activeKey);
				} catch {
					entry = undefined;
				}
				if (entry?.fullAt) lines.push(`Last usage request: ${Math.max(0, Math.round((now - entry.fullAt) / MINUTE))}m ago`);
				if (lastError) {
					const wait = activeBrand ? nextAllowed(entry, activeBrand, now) - now : 0;
					lines.push(`Last error: ${ERROR_TEXT[lastError]}${wait > 0 ? ` Next try in ~${Math.ceil(wait / MINUTE)}m.` : ""}`);
				}
				if (cacheBroken) lines.push("The cache directory is not writable; each pi window polls on its own.");
			}
			lines.push(`Codex fallback: ${settings.codexFallback ? "on" : "off"} · palette: ${settings.palette}`);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
