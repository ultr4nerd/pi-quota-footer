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
	it("falls back to five_hour/seven_day", () => {
		const snap = parseClaudeUsage({ five_hour: { utilization: 20, resets_at: "2026-01-01T15:00:00Z" }, seven_day: null }, NOW);
		assert.deepEqual(snap.limits.map((l) => [l.label, l.left]), [["5h", 80]]);
	});
	it("clamps out-of-range values", () => {
		const snap = parseClaudeUsage({ limits: [{ kind: "session", group: "session", percent: 140 }] }, NOW);
		assert.equal(snap.limits[0].left, 0);
	});
	it("throws on unknown shapes so previous data is kept", () => {
		assert.throws(() => parseClaudeUsage({ something: "else" }, NOW));
		assert.throws(() => parseClaudeUsage(null, NOW));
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
				"anthropic-ratelimit-unified-5h-reset": "1797051600",
				"Anthropic-Ratelimit-Unified-7d-Utilization": "0.6",
			},
			NOW,
		);
		assert.deepEqual(out.map((l) => [l.label, Math.round(l.left), l.resetAt]), [
			["5h", 64, 1797051600000],
			["7d", 40, null],
		]);
	});
	it("ignores blank and invalid values", () => {
		assert.deepEqual(
			claudeFromHeaders({ "anthropic-ratelimit-unified-5h-utilization": " ", "anthropic-ratelimit-unified-7d-utilization": "abc" }, NOW),
			[],
		);
	});
});

describe("parseChatGptUsage", () => {
	it("reads windows and reset credits", () => {
		const snap = parseChatGptUsage(
			{
				rate_limit: {
					primary_window: { used_percent: 9, limit_window_seconds: 18000, reset_at: 1797056866 },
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
		assert.equal(snap.limits[0].resetAt, 1797056866000);
		assert.equal(snap.limits[1].resetAt, NOW + 3600_000);
		assert.equal(snap.extra, "2 resets");
	});
	it("throws on unknown shapes", () => {
		assert.throws(() => parseChatGptUsage({ nope: true }, NOW));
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
		const s = resolveSettings({ palette: "neon", barCells: 99, showResets: "yes" }, {});
		assert.equal(s.palette, "theme");
		assert.equal(s.barCells, 20);
		assert.equal(s.showResets, true);
	});
});
