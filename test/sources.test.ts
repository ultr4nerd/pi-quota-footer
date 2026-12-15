import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseChatGptUsage } from "../src/sources/chatgpt.ts";
import { claudeFromHeaders, parseClaudeUsage } from "../src/sources/claude.ts";
import { resolveSettings, DEFAULTS } from "../src/settings.ts";

const NOW = Date.UTC(2026, 0, 1, 12);

describe("parseClaudeUsage", () => {
	it("reads the limits array including per-model limits", () => {
		const snap = parseClaudeUsage(
			{
				limits: [
					{ kind: "session", group: "session", percent: 10, percent_precise: 9.9, resets_at: "2026-01-01T15:00:00Z" },
					{ kind: "weekly_all", group: "weekly", percent: 57, resets_at: "2026-01-03T09:00:00Z" },
					{ kind: "weekly_scoped", group: "weekly", percent: 1, percent_precise: 0.2, scope: { model: { display_name: "Fable" } }, resets_at: "2026-01-03T09:00:00Z" },
					{ kind: "weird" },
				],
			},
			NOW,
		);
		assert.deepEqual(
			snap.limits.map((l) => [l.label, l.short, l.scoped, Math.round(l.left * 10) / 10]),
			[
				["5h", "5h", false, 90.1],
				["7d", "7d", false, 43],
				["Fable", "F", true, 99.8],
			],
		);
		assert.equal(snap.limits[0].windowMs, 5 * 3600_000);
		assert.equal(snap.limits[0].resetAt, Date.parse("2026-01-01T15:00:00Z"));
	});
	it("shows no session window on plans without a 5-hour limit (e.g. verified Ultra)", () => {
		// Shape returned for a verified Ultra account: five_hour is null and limits has no session entry.
		const snap = parseClaudeUsage(
			{
				five_hour: null,
				seven_day: { utilization: 3, resets_at: "2026-01-03T09:00:00Z" },
				limits: [
					{ kind: "weekly_all", group: "weekly", percent: 3, percent_precise: 2.4, resets_at: "2026-01-03T09:00:00Z", scope: null, is_active: true },
					{ kind: "weekly_scoped", group: "weekly", percent: 1, percent_precise: 0.4, resets_at: "2026-01-03T09:00:00Z", scope: { model: { id: null, display_name: "Fable" }, surface: null }, is_active: false },
				],
			},
			NOW,
		);
		assert.deepEqual(
			snap.limits.map((l) => [l.label, l.scoped, Math.round(l.left * 10) / 10]),
			[
				["7d", false, 97.6],
				["Fable", true, 99.6],
			],
		);
		assert.ok(!snap.limits.some((l) => l.id === "session"));
		// Legacy shape alone: five_hour null is not an error either.
		const legacy = parseClaudeUsage({ five_hour: null, seven_day: { utilization: 3 } }, NOW);
		assert.deepEqual(legacy.limits.map((l) => l.id), ["weekly"]);
	});
	it("falls back to five_hour/seven_day", () => {
		const snap = parseClaudeUsage({ five_hour: { utilization: 20, resets_at: "2026-01-01T15:00:00Z" }, seven_day: null }, NOW);
		assert.deepEqual(snap.limits.map((l) => [l.label, l.left]), [["5h", 80]]);
	});
	it("clamps out-of-range values", () => {
		const snap = parseClaudeUsage({ limits: [{ kind: "session", group: "session", percent: 140 }] }, NOW);
		assert.equal(snap.limits[0].left, 0);
	});
	it("throws on unknown or empty shapes so previous data is kept", () => {
		assert.throws(() => parseClaudeUsage({ something: "else" }, NOW));
		assert.throws(() => parseClaudeUsage(null, NOW));
		assert.throws(() => parseClaudeUsage({ limits: [] }, NOW));
		assert.throws(() => parseClaudeUsage({ limits: [{ kind: "x" }] }, NOW));
	});
	it("reads legacy per-model weekly limits", () => {
		const snap = parseClaudeUsage({ seven_day: { utilization: 50 }, seven_day_opus: { utilization: 10 } }, NOW);
		assert.deepEqual(snap.limits.map((l) => [l.id, l.label, l.scoped]), [["weekly", "7d", false], ["weekly:opus-adc96e398532", "Opus", true]]);
	});
	it("infers the session window from kind alone and ignores inherited keys", () => {
		const snap = parseClaudeUsage({ limits: [{ kind: "session", percent: 5 }, { kind: "x", group: "constructor", percent: 5 }] }, NOW);
		assert.deepEqual(snap.limits.map((l) => [l.id, l.windowMs]), [["session", 5 * 3600_000]]);
	});
	it("gives distinct ids to distinct non-ASCII scopes", () => {
		const snap = parseClaudeUsage({ limits: ["模型", "模型二"].map((n) => ({ kind: "s", group: "weekly", percent: 1, scope: { model: { display_name: n } } })) }, NOW);
		assert.equal(new Set(snap.limits.map((l) => l.id)).size, 2);
	});
	it("reads only the weekly window when headers carry no 5h window", () => {
		const out = claudeFromHeaders({ "anthropic-ratelimit-unified-7d-utilization": "0.02", "anthropic-ratelimit-unified-7d-reset": String(NOW / 1000 + 3600), "anthropic-ratelimit-unified-representative-claim": "seven_day" }, NOW);
		assert.deepEqual(out.map((l) => [l.id, l.left]), [["weekly", 98]]);
	});
	it("avoids floating-point underflow in percentages", () => {
		assert.equal(Math.floor(claudeFromHeaders({ "anthropic-ratelimit-unified-5h-utilization": "0.55" }, NOW)[0].left), 45);
	});
	it("sanitizes model names", () => {
		const snap = parseClaudeUsage({ limits: [{ kind: "weekly_scoped", group: "weekly", percent: 1, scope: { model: { display_name: "Fa\nble\x1b[31m" } } }] }, NOW);
		assert.equal(snap.limits[0].label, "Fa ble");
	});
});

describe("claudeFromHeaders", () => {
	it("reads 5h/7d utilization and reset", () => {
		const out = claudeFromHeaders(
			{
				"anthropic-ratelimit-unified-5h-utilization": "0.36",
				"anthropic-ratelimit-unified-5h-reset": String(NOW / 1000 + 3600),
				"Anthropic-Ratelimit-Unified-7d-Utilization": "0.6",
			},
			NOW,
		);
		assert.deepEqual(out.map((l) => [l.label, Math.round(l.left), l.resetAt]), [
			["5h", 64, NOW + 3600_000],
			["7d", 40, null],
		]);
	});
	it("ignores blank, hex and invalid values", () => {
		assert.deepEqual(
			claudeFromHeaders(
				{ "anthropic-ratelimit-unified-5h-utilization": " ", "anthropic-ratelimit-unified-7d-utilization": "0x1" },
				NOW,
			),
			[],
		);
	});
});

describe("parseChatGptUsage", () => {
	it("reads windows and reset credits", () => {
		const snap = parseChatGptUsage(
			{
				rate_limit: {
					primary_window: { used_percent: 9, limit_window_seconds: 18000, reset_at: NOW / 1000 + 7200 },
					secondary_window: { used_percent: 4, limit_window_seconds: 604800, reset_after_seconds: 3600 },
				},
				rate_limit_reset_credits: { available_count: 2 },
			},
			NOW,
		);
		assert.deepEqual(snap.limits.map((l) => [l.label, l.left]), [
			["5h", 91],
			["7d", 96],
		]);
		assert.equal(snap.limits[0].resetAt, NOW + 7200_000);
		assert.equal(snap.limits[1].resetAt, NOW + 3600_000);
		assert.equal(snap.extra, "2 resets");
	});
	it("throws on unknown or empty shapes", () => {
		assert.throws(() => parseChatGptUsage({ nope: true }, NOW));
		assert.throws(() => parseChatGptUsage({ rate_limit: null }, NOW));
		assert.throws(() => parseChatGptUsage({ rate_limit: {} }, NOW));
	});
	it("bounds durations and credits", () => {
		const snap = parseChatGptUsage(
			{ rate_limit: { primary_window: { used_percent: 1, limit_window_seconds: 1e300, reset_after_seconds: 1e300 } }, rate_limit_reset_credits: { available_count: 2.5 } },
			NOW,
		);
		assert.equal(snap.limits[0].windowMs, null);
		assert.equal(snap.limits[0].resetAt, null);
		assert.equal(snap.extra, undefined);
	});
});

describe("resolveSettings", () => {
	it("uses defaults", () => {
		assert.deepEqual(resolveSettings(undefined, undefined), DEFAULTS);
	});
	it("only honors codexFallback from global settings", () => {
		assert.equal(resolveSettings({ codexFallback: true }, undefined).codexFallback, false);
		assert.equal(resolveSettings({}, { codexFallback: true }).codexFallback, true);
	});
	it("validates values", () => {
		assert.equal(resolveSettings({ palette: "ultramarine" }, {}).palette, "ultramarine");
		const s = resolveSettings({ palette: "neon", barCells: 99, showResets: "yes" }, {});
		assert.equal(s.palette, "theme");
		assert.equal(s.barCells, 20);
		assert.equal(s.showResets, true);
	});
});
