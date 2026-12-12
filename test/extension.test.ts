/**
 * End-to-end behavior of the extension against a fake pi host. All requests are mocked;
 * tokens are fixtures.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadThemeFromPath } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import quotaFooter from "../src/index.ts";

const CLAUDE = { provider: "anthropic", id: "claude-x", name: "Claude Opus 9", baseUrl: "https://api.anthropic.com" };
const OTHER = { provider: "local", id: "llama", name: "Llama", baseUrl: "http://localhost:1234" };
const TOKEN = "sk-ant-oat-fixture";

const darkJson = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent").replace(/index\.js$/, "modes/interactive/theme/dark.json"));
const realTheme: Theme = loadThemeFromPath(darkJson, "truecolor");
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");
// Real theme colors, but rendered output compared without ANSI codes.
const theme = realTheme;

const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const cacheDir = (agentDir: string) => join(agentDir, "cache", "quota-footer");
/** Simulate the next slot: remove polling claims. */
function clearClaims(agentDir: string) {
	for (const f of readdirSync(cacheDir(agentDir))) if (f.endsWith(".claim")) rmSync(join(cacheDir(agentDir), f));
}
/** Make the next request due: no recent attempt and a fresh claim slot. */
function forceDue(agentDir: string) {
	const file = join(cacheDir(agentDir), "claude.json");
	const e = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({ ...e, attemptAt: 0 }));
	clearClaims(agentDir);
}
const deferred = <T>() => {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
};

/** Each host is one pi window. Pass `sharedDir` to simulate another window on the same machine. */
function host(t: TestContext, opts: { usage?: () => Response | Promise<Response> } = {}, sharedDir?: string) {
	const agentDir = sharedDir ?? mkdtempSync(join(tmpdir(), "qf-agent-"));
	const prevDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const realFetch = globalThis.fetch;
	const calls: string[] = [];
	let usage = opts.usage ?? (() => Response.json({ limits: [{ kind: "session", group: "session", percent: 40 }, { kind: "x", group: "weekly", percent: 20, scope: { model: { display_name: "Fable" } } }] }));
	const myFetch = (async (url: string) => {
		calls.push(String(url));
		return usage();
	}) as typeof fetch;
	globalThis.fetch = myFetch;

	const handlers = new Map<string, (e: unknown, ctx: unknown) => unknown>();
	let command: any;
	let footer: any;
	let widget: any;
	let notified = "";
	const ui = {
		setFooter(factory: any) {
			footer?.dispose(); // pi disposes the previous footer before creating the next
			footer = factory?.({ requestRender() {} }, theme, {
				onBranchChange: () => () => {},
				getExtensionStatuses: () => new Map([["x", "status"]]),
				getGitBranch: () => "main",
			});
		},
		setWidget(_k: string, factory: any) {
			widget = factory?.({}, theme);
		},
		notify(s: string) {
			notified = s;
		},
	};
	let authGate: Promise<void> | undefined;
	const ctx: any = {
		ui,
		cwd: agentDir,
		mode: "tui",
		model: CLAUDE,
		getContextUsage: () => ({ percent: 10 }),
		modelRegistry: {
			isUsingOAuth: () => true,
			async getApiKeyAndHeaders() {
				if (authGate) await authGate;
				return { ok: true, apiKey: TOKEN };
			},
		},
	};
	const pi: any = {
		on: (n: string, h: any) => handlers.set(n, h),
		registerCommand: (_n: string, c: any) => (command = c),
		getSettings: () => ({}),
		getSessionName: () => "s",
	};
	quotaFooter(pi);
	const fire = async (name: string, event: unknown = {}) => {
		await handlers.get(name)?.(event, ctx);
		for (let i = 0; i < 5; i++) await flush();
	};
	t.after(async () => {
		await fire("session_shutdown");
		if (globalThis.fetch === myFetch) globalThis.fetch = realFetch;
		if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevDir;
		if (!sharedDir) rmSync(agentDir, { recursive: true, force: true });
	});
	return {
		ctx,
		ui,
		calls,
		agentDir,
		fire,
		setUsage: (fn: typeof usage) => (usage = fn),
		gateAuth: (p: Promise<void> | undefined) => (authGate = p),
		render: () => (footer ? strip(footer.render(200)[0]) : undefined),
		header: () => (widget ? strip(widget.render(100)[0]) : undefined),
		status: async () => (await command.handler("", ctx), notified),
		cacheText: () => readdirSync(join(agentDir, "cache", "quota-footer")).filter((f) => f.endsWith(".json")).map((f) => readFileSync(join(agentDir, "cache", "quota-footer", f), "utf8")).join("\n"),
	};
}

it("fetches once, renders, and respects the interval", async (t) => {
	const a = host(t);
	await a.fire("session_start");
	assert.equal(a.calls.length, 1);
	assert.match(a.render()!, /5h .* 60% .*Fable .* 80% .*│ Opus 9/);
	assert.match(a.header()!, /main$/);
	await a.fire("agent_settled");
	assert.equal(a.calls.length, 1, "interval respected");
	assert.doesNotMatch(a.cacheText(), new RegExp(TOKEN), "no credentials in the cache");
});

it("never stores or shows raw error text", async (t) => {
	const a = host(t, {
		usage: () => {
			throw new TypeError(`Invalid header value ${TOKEN}`);
		},
	});
	await a.fire("session_start");
	assert.doesNotMatch(a.cacheText(), /Invalid header|fixture/);
	const status = await a.status();
	assert.match(status, /Network error/);
	assert.doesNotMatch(status, /fixture/);
	assert.match(a.render()!, /usage: no data/);
});

it("keeps last good data on an unusable response and backs off", async (t) => {
	const a = host(t);
	await a.fire("session_start");
	a.setUsage(() => Response.json({ limits: [] }));
	forceDue(a.agentDir);
	await a.fire("agent_settled");
	assert.equal(a.calls.length, 2);
	assert.match(a.render()!, /60%/);
	assert.match(await a.status(), /Unrecognized usage response/);
});

it("a late auth lookup for the previous model cannot bring its data back", async (t) => {
	const a = host(t);
	const gate = deferred<void>();
	a.gateAuth(gate.promise);
	const start = a.fire("session_start"); // Claude auth pending
	await flush();
	a.ctx.model = OTHER;
	await a.fire("model_select");
	a.gateAuth(undefined);
	gate.resolve();
	await start;
	for (let i = 0; i < 10; i++) await flush();
	assert.equal(a.calls.length, 0, "no request for the abandoned selection");
	assert.doesNotMatch(a.render()!, /5h/);
	assert.match(await a.status(), /No subscription usage for provider "local"/);
});

it("passive headers update 5h and keep per-model limits", async (t) => {
	const a = host(t);
	await a.fire("session_start");
	await a.fire("after_provider_response", { status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.9" } });
	assert.match(a.render()!, /5h .* 10% .*Fable .* 80%/);
});

it("ignores passive headers for non-subscription models", async (t) => {
	const a = host(t);
	a.ctx.model = OTHER;
	await a.fire("session_start");
	await a.fire("after_provider_response", { status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.9" } });
	assert.doesNotMatch(a.render()!, /5h/);
});

it("stops all work and removes its header when another extension replaces the footer", async (t) => {
	const a = host(t);
	await a.fire("session_start");
	a.ui.setFooter(() => ({ render: () => ["other"], invalidate() {} }));
	assert.equal(a.header(), undefined, "header widget removed");
	await a.fire("model_select");
	await a.fire("agent_settled");
	assert.equal(a.calls.length, 1, "no polling after replacement");
});

it("reinstalling (reload) keeps the header and keeps working", async (t) => {
	const a = host(t);
	await a.fire("session_start");
	await a.fire("session_start");
	assert.match(a.header()!, /main$/);
	assert.match(a.render()!, /5h/);
});

it("does nothing outside the interactive TUI", async (t) => {
	const a = host(t);
	a.ctx.mode = "print";
	await a.fire("session_start");
	await a.fire("after_provider_response", { status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.9" } });
	assert.equal(a.calls.length, 0);
	assert.equal(a.render(), undefined);
});

it("hides the previous subscription immediately when switching to an unrelated model", async (t) => {
	const a = host(t);
	await a.fire("session_start");
	assert.match(a.render()!, /5h/);
	const gate = deferred<void>();
	a.gateAuth(gate.promise);
	a.ctx.model = OTHER;
	const sel = a.fire("model_select");
	assert.doesNotMatch(a.render()!, /5h/, "cleared before auth resolves");
	gate.resolve();
	await sel;
});

it("a slow failure cannot overwrite a newer success", async (t) => {
	const a = host(t);
	const slow = deferred<Response>();
	a.setUsage(() => slow.promise);
	const start = a.fire("session_start");
	await flush();
	// Another process succeeds meanwhile (new attempt id).
	const file = join(a.agentDir, "cache", "quota-footer", "claude.json");
	const e = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({ ...e, attemptId: "other", fullAt: Date.now(), error: undefined }));
	slow.resolve(new Response("nope", { status: 503 }));
	await start;
	for (let i = 0; i < 5; i++) await flush();
	assert.equal(JSON.parse(readFileSync(file, "utf8")).error, undefined);
});

it("honors a long Retry-After across instances", async (t) => {
	const a = host(t, { usage: () => new Response("", { status: 429, headers: { "retry-after": "7200" } }) });
	await a.fire("session_start");
	const file = join(a.agentDir, "cache", "quota-footer", "claude.json");
	const e = JSON.parse(readFileSync(file, "utf8"));
	// Pretend the normal interval and backoff have passed.
	writeFileSync(file, JSON.stringify({ ...e, attemptAt: 0, failAt: 0 }));
	clearClaims(a.agentDir);
	await a.fire("agent_settled");
	assert.equal(a.calls.length, 1);
	assert.match(await a.status(), /Rate limited/);
});

it("an expired Codex login dims cached ChatGPT data without a request", async (t) => {
	const a = host(t);
	const codexHome = join(a.agentDir, "codex");
	mkdirSync(codexHome);
	const jwt = (exp: number) => `x.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.y`;
	writeFileSync(join(codexHome, "auth.json"), JSON.stringify({ tokens: { access_token: jwt(1), account_id: "acct" } }));
	process.env.CODEX_HOME = codexHome;
	t.after(() => delete process.env.CODEX_HOME);
	writeFileSync(join(a.agentDir, "settings.json"), JSON.stringify({ quotaFooter: { codexFallback: true } }));
	a.ctx.model = { provider: "openai", id: "gpt", name: "GPT", baseUrl: "https://api.openai.com/v1" };
	a.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "opaque-oauth" });
	await a.fire("session_start");
	assert.equal(a.calls.length, 0);
	assert.match(await a.status(), /Codex CLI login has expired/);
});

it("does not use ChatGPT usage for non-OAuth OpenAI credentials", async (t) => {
	const a = host(t);
	a.ctx.model = { provider: "openai", id: "gpt", name: "GPT", baseUrl: "https://api.openai.com/v1" };
	a.ctx.modelRegistry.isUsingOAuth = () => false;
	a.ctx.modelRegistry.getApiKeyAndHeaders = async () => ({ ok: true, apiKey: "opaque-key" });
	await a.fire("session_start");
	assert.equal(a.calls.length, 0);
	assert.match(await a.status(), /not signed in with a ChatGPT subscription/);
});

it("stops reacting after shutdown even before the footer is disposed", async (t) => {
	const a = host(t);
	await a.fire("session_start");
	await a.fire("session_shutdown");
	const before = readFileSync(join(a.agentDir, "cache", "quota-footer", "claude.json"), "utf8");
	await a.fire("after_provider_response", { status: 200, headers: { "anthropic-ratelimit-unified-5h-utilization": "0.9" } });
	assert.equal(readFileSync(join(a.agentDir, "cache", "quota-footer", "claude.json"), "utf8"), before);
});

it("a window that loses the polling turn picks up the winner's result", async (t) => {
	const a = host(t);
	const slow = deferred<Response>();
	a.setUsage(() => slow.promise);
	const first = a.fire("session_start");
	await flush();
	// Simulate a second pi window: same agent dir, its own extension instance.
	const b = host(t, {}, a.agentDir);
	await b.fire("session_start");
	assert.equal(a.calls.length + b.calls.length, 1, "only one request");
	slow.resolve(Response.json({ limits: [{ kind: "session", group: "session", percent: 10 }] }));
	await first;
	await new Promise((r) => setTimeout(r, 5_200));
	for (let i = 0; i < 5; i++) await flush();
	assert.match(b.render()!, /5h .* 90%/);
});
