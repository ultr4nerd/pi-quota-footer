/**
 * End-to-end behavior of the extension against a fake pi host. All requests are mocked;
 * tokens are fixtures.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
const deferred = <T>() => {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => (resolve = r));
	return { promise, resolve };
};

function host(t: TestContext, opts: { usage?: () => Response | Promise<Response> } = {}) {
	const agentDir = mkdtempSync(join(tmpdir(), "qf-agent-"));
	const prevDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const realFetch = globalThis.fetch;
	const calls: string[] = [];
	let usage = opts.usage ?? (() => Response.json({ limits: [{ kind: "session", group: "session", percent: 40 }, { kind: "x", group: "weekly", percent: 20, scope: { model: { display_name: "Fable" } } }] }));
	globalThis.fetch = (async (url: string) => {
		calls.push(String(url));
		return usage();
	}) as typeof fetch;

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
		globalThis.fetch = realFetch;
		if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = prevDir;
		rmSync(agentDir, { recursive: true, force: true });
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
	// Force the next attempt to be due.
	const file = join(a.agentDir, "cache", "quota-footer", "claude.json");
	const e = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify({ ...e, attemptAt: 0 }));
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
