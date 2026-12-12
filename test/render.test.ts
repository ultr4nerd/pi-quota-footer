import { visibleWidth } from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type FooterInput, type Painter, renderFooter, renderHeader } from "../src/render.ts";
import { DEFAULTS } from "../src/settings.ts";
import type { Limit, Snapshot } from "../src/types.ts";

const NOW = Date.UTC(2026, 0, 1, 12);
const H = 3600_000;

/** Plain painter: no colors, underline shown as "_" after the cell. */
const plainPainter: Painter = {
	usage: (_l, s) => s,
	context: (_l, s) => s,
	model: (s) => s,
	label: (s) => s,
	dim: (s) => s,
	underline: (s) => `${s}_`,
};
/** ANSI painter, to check widths with escape codes. */
const ansiPainter: Painter = {
	usage: (l, s) => `\x1b[3${l + 1}m${s}\x1b[39m`,
	context: (l, s) => `\x1b[3${l + 4}m${s}\x1b[39m`,
	model: (s) => `\x1b[35m${s}\x1b[39m`,
	label: (s) => `\x1b[2m${s}\x1b[22m`,
	dim: (s) => `\x1b[2m${s}\x1b[22m`,
	underline: (s) => `\x1b[4m${s}\x1b[24m`,
};

const lim = (o: Partial<Limit>): Limit => ({ id: o.label ?? "session", label: "5h", short: "5h", scoped: false, left: 60, resetAt: NOW + 2 * H, windowMs: 5 * H, obsAt: NOW, ...o });
const snap: Snapshot = {
	brand: "claude",
	limits: [
		lim({}),
		lim({ label: "7d", short: "7d", left: 40, resetAt: NOW + 31 * H, windowMs: 168 * H }),
		lim({ label: "Fable", short: "F", scoped: true, left: 99, resetAt: NOW + 31 * H, windowMs: 168 * H }),
	],
};
const input = (o: Partial<FooterInput> = {}): FooterInput => ({
	snap,
	noData: false,
	modelName: "Opus 5.5",
	contextPercent: 12.5,
	settings: DEFAULTS,
	now: NOW,
	...o,
});

describe("renderFooter", () => {
	it("full width shows bars, resets, pace markers and context bar", () => {
		const line = renderFooter(200, input(), plainPainter).trim();
		assert.equal(
			line,
			"5h ▮▮▮▮_▮▮▯▯▯▯ 60% 2h00m  7d ▮▮_▮▮▯▯▯▯▯▯ 40% 1d7h  Fable ▮▮_▮▮▮▮▮▮▮▮ 99% 1d7h  │ Opus 5.5 ▮▯▯▯▯▯▯▯▯▯ 13%".replaceAll("▯", "▮"),
		);
	});
	it("always fits the width, with or without ANSI", () => {
		for (const p of [plainPainter, ansiPainter]) {
			for (let w = 0; w <= 200; w++) {
				const line = renderFooter(w, input(), p);
				assert.ok(visibleWidth(line) <= w, `width ${w}: ${visibleWidth(line)}`);
			}
		}
	});
	it("degrades: drops bars, then resets, then usage", () => {
		const widths = [200, 75, 45, 25].map((w) => renderFooter(w, input(), plainPainter).trim());
		assert.match(widths[0], /▮.*Fable ▮/);
		assert.doesNotMatch(widths[1], /▮▮▮▮▮▮▮▮▮▮/);
		assert.match(widths[2], /F 99%/);
		assert.equal(widths[3], "Opus 5.5  13%");
	});
	it("keeps context when extremely narrow", () => {
		assert.match(renderFooter(8, input(), plainPainter), /13%$/);
	});
	it("shows a no-data hint", () => {
		assert.match(renderFooter(120, input({ snap: null, noData: true }), plainPainter), /usage: no data/);
		assert.doesNotMatch(renderFooter(120, input({ snap: null }), plainPainter), /usage/);
	});
	it("marks stale windows and hides their pace marker", () => {
		const old = { ...snap, limits: [lim({ obsAt: NOW - 2 * H })] };
		const line = renderFooter(120, input({ snap: old }), plainPainter);
		assert.match(line, / \?  │/);
		assert.doesNotMatch(line, /_/);
	});
	it("staleAll dims everything", () => {
		const line = renderFooter(200, input({ staleAll: true }), plainPainter);
		assert.doesNotMatch(line, /_/);
		assert.match(line, / \?  │/);
	});
	it("handles unknown context", () => {
		assert.match(renderFooter(120, input({ contextPercent: null }), plainPainter), /Opus 5\.5 \?%$/);
		assert.match(renderFooter(120, input({ contextPercent: undefined }), plainPainter), /Opus 5\.5$/);
	});
	it("sanitizes model names", () => {
		assert.doesNotMatch(renderFooter(120, input({ modelName: "A\nB" }), plainPainter), /\n/);
	});
});

describe("renderHeader", () => {
	const h = { cwd: "~/projects/app", session: "fix-login", statuses: ["\x1b[2mlint ok\x1b[22m"], branch: "main" };
	it("puts path left and branch right", () => {
		const line = renderHeader(80, h, plainPainter);
		assert.ok(line.startsWith("~/projects/app • fix-login"));
		assert.ok(line.endsWith("main"));
		assert.equal(visibleWidth(line), 80);
	});
	it("drops statuses before the branch, then truncates the path", () => {
		assert.doesNotMatch(renderHeader(40, h, plainPainter), /lint/);
		assert.match(renderHeader(40, h, plainPainter), /main$/);
		for (let w = 0; w <= 120; w++) assert.ok(visibleWidth(renderHeader(w, h, ansiPainter)) <= w, `width ${w}`);
	});
	it("removes newlines from statuses and session names", () => {
		assert.doesNotMatch(renderHeader(120, { ...h, session: "a\nb", statuses: ["x\ny"] }, plainPainter), /\n/);
	});
});
