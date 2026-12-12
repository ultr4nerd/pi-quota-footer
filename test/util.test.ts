import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Limit } from "../src/types.ts";
import {
	countdown,
	epochSecondsToMs,
	isStale,
	mergeEndpoint,
	mergePassive,
	paceCell,
	parseRetryAfter,
	plain,
	shortenHome,
	statusText,
	usageLevel,
	contextLevel,
	decimal,
	firstGrapheme,
	HOUR,
	MINUTE,
} from "../src/util.ts";

const NOW = Date.UTC(2026, 0, 1, 12);
const limit = (o: Partial<Limit>): Limit => ({
	id: o.label === "7d" ? "weekly" : o.label && o.label !== "5h" ? `x:${o.label}` : "session",
	label: "5h",
	short: "5h",
	scoped: false,
	left: 50,
	resetAt: NOW + 2 * HOUR,
	windowMs: 5 * HOUR,
	obsAt: NOW,
	...o,
});

describe("countdown", () => {
	it("formats minutes, hours and days", () => {
		assert.equal(countdown(NOW + 42 * MINUTE, NOW), "42m");
		assert.equal(countdown(NOW + 3 * HOUR + 5 * MINUTE, NOW), "3h05m");
		assert.equal(countdown(NOW + 31 * HOUR, NOW), "1d7h");
	});
	it("is empty when unknown or passed", () => {
		assert.equal(countdown(null, NOW), "");
		assert.equal(countdown(NOW - 1, NOW), "");
	});
});

describe("paceCell", () => {
	it("marks the share of time left", () => {
		// 2h of 5h left = 40% → 4th cell (index 3) of 10
		assert.equal(paceCell(limit({}), 10, NOW), 3);
		// 31h of 168h left ≈ 18% → 2nd cell (index 1)
		assert.equal(paceCell(limit({ resetAt: NOW + 31 * HOUR, windowMs: 168 * HOUR }), 10, NOW), 1);
	});
	it("stays inside the bar", () => {
		assert.equal(paceCell(limit({ resetAt: NOW + 5 * HOUR }), 10, NOW), 9);
		assert.equal(paceCell(limit({ resetAt: NOW + 1 }), 10, NOW), 0);
	});
	it("is null without timing info or after reset", () => {
		assert.equal(paceCell(limit({ resetAt: null }), 10, NOW), null);
		assert.equal(paceCell(limit({ windowMs: null }), 10, NOW), null);
		assert.equal(paceCell(limit({ resetAt: NOW - 1 }), 10, NOW), null);
		assert.equal(paceCell(limit({}), 0, NOW), null);
	});
});

describe("levels", () => {
	it("usage thresholds", () => {
		assert.deepEqual([80, 30, 29, 20, 19, 10, 9, 0].map(usageLevel), [0, 0, 1, 1, 2, 2, 3, 3]);
	});
	it("context thresholds", () => {
		assert.deepEqual([0, 69, 70, 84, 85, 94, 95, 100].map(contextLevel), [0, 0, 1, 1, 2, 2, 3, 3]);
	});
});

describe("isStale", () => {
	it("by age or passed reset", () => {
		assert.equal(isStale(limit({}), NOW), false);
		assert.equal(isStale(limit({ obsAt: NOW - 31 * MINUTE }), NOW), true);
		assert.equal(isStale(limit({ resetAt: NOW - 1 }), NOW), true);
	});
	it("is inclusive at 30 minutes and rejects future observations", () => {
		assert.equal(isStale(limit({ obsAt: NOW - 30 * MINUTE }), NOW), true);
		assert.equal(isStale(limit({ obsAt: NOW + 10 * MINUTE }), NOW), true);
	});
});

describe("merging", () => {
	it("passive updates only touch their windows", () => {
		const fable = limit({ label: "Fable", short: "F", scoped: true, left: 99, obsAt: NOW - 20 * MINUTE });
		const prev = { brand: "claude" as const, limits: [limit({ left: 60, obsAt: NOW - MINUTE }), limit({ label: "7d", obsAt: NOW - MINUTE }), fable] };
		const next = mergePassive(prev, "claude", [limit({ left: 55, obsAt: NOW })], NOW);
		assert.equal(next.limits[0].left, 55);
		assert.equal(next.limits[2].obsAt, fable.obsAt, "Fable keeps its own observation time");
	});
	it("passive updates never overwrite newer data", () => {
		const prev = { brand: "claude" as const, limits: [limit({ left: 40, obsAt: NOW })] };
		assert.equal(mergePassive(prev, "claude", [limit({ left: 70, obsAt: NOW - 1 })], NOW).limits[0].left, 40);
	});
	it("passive keeps a still-valid reset when the update has none", () => {
		const prev = { brand: "claude" as const, limits: [limit({ resetAt: NOW + HOUR, obsAt: NOW - MINUTE })] };
		assert.equal(mergePassive(prev, "claude", [limit({ resetAt: null })], NOW).limits[0].resetAt, NOW + HOUR);
	});
	it("merges by id, not by label", () => {
		const prev = { brand: "claude" as const, limits: [limit({ id: "weekly", label: "7d", left: 40, obsAt: NOW })] };
		const fetched = { brand: "claude" as const, limits: [limit({ id: "weekly:7d", label: "7d", scoped: true, left: 90, obsAt: NOW - 1 })] };
		assert.equal(mergeEndpoint(fetched, prev).limits[0].left, 90);
	});
	it("endpoint keeps a newer passive window it did not return", () => {
		const prev = { brand: "claude" as const, limits: [limit({ id: "weekly", label: "7d", obsAt: NOW + 10 })] };
		const fetched = { brand: "claude" as const, limits: [limit({ obsAt: NOW })] };
		assert.deepEqual(mergeEndpoint(fetched, prev).limits.map((l) => l.id), ["session", "weekly"]);
		const old = { brand: "claude" as const, limits: [limit({ id: "weekly", label: "7d", obsAt: NOW - 10 })] };
		assert.deepEqual(mergeEndpoint(fetched, old).limits.map((l) => l.id), ["session"]);
	});
	it("passive inserts 5h first", () => {
		const prev = { brand: "claude" as const, limits: [limit({ label: "7d" })] };
		assert.deepEqual(mergePassive(prev, "claude", [limit({ label: "5h" })], NOW).limits.map((l) => l.label), ["5h", "7d"]);
	});
	it("endpoint decides membership but keeps fresher windows", () => {
		const prev = { brand: "claude" as const, limits: [limit({ left: 20, obsAt: NOW }), limit({ label: "Gone", obsAt: NOW - 10 })] };
		const fetched = { brand: "claude" as const, limits: [limit({ left: 50, obsAt: NOW - 1 }), limit({ label: "7d" })] };
		const merged = mergeEndpoint(fetched, prev);
		assert.deepEqual(merged.limits.map((l) => l.label), ["5h", "7d"]);
		assert.equal(merged.limits[0].left, 20);
	});
});

describe("text safety", () => {
	it("plain strips escapes and newlines", () => {
		assert.equal(plain("a\x1b[31mb\x1b[0m\nc\td"), "ab c d");
		assert.equal(plain("x\x1b]8;;http://e\x07y"), "xy");
	});
	it("statusText keeps SGR only and resets at the end", () => {
		assert.equal(statusText("\x1b[2mok\x1b[22m\nnext\x1b[2J"), "\x1b[2mok\x1b[22m next[2J\x1b[0m");
		assert.equal(statusText("plain"), "plain");
	});
	it("strips C1 controls", () => {
		assert.equal(plain("a\u009bb\u0085c"), "a b c");
	});
	it("firstGrapheme keeps emoji whole", () => {
		assert.equal(firstGrapheme("👩‍💻 Dev"), "👩‍💻");
		assert.equal(firstGrapheme("Fable"), "F");
	});
	it("shortenHome respects path boundaries", () => {
		assert.equal(shortenHome("/Users/alice", "/Users/alice", "/"), "~");
		assert.equal(shortenHome("/Users/alice/p", "/Users/alice", "/"), "~/p");
		assert.equal(shortenHome("/Users/alice-work", "/Users/alice", "/"), "/Users/alice-work");
	});
});

describe("parsing helpers", () => {
	it("epochSecondsToMs validates range and blanks", () => {
		assert.equal(epochSecondsToMs("1797051600"), 1797051600000);
		assert.equal(epochSecondsToMs(" "), null);
		assert.equal(epochSecondsToMs("1797051600000"), null);
		assert.equal(epochSecondsToMs(undefined), null);
	});
	it("decimal rejects hex, exponents and blanks", () => {
		assert.equal(decimal("0x10"), null);
		assert.equal(decimal("1e2"), null);
		assert.equal(decimal(" "), null);
		assert.equal(decimal("0.36"), 0.36);
	});
	it("parseRetryAfter caps huge values", () => {
		assert.equal(parseRetryAfter("99999999999", NOW), 6 * HOUR);
	});
	it("parseRetryAfter handles seconds and dates", () => {
		assert.equal(parseRetryAfter("30", NOW), 30_000);
		assert.equal(parseRetryAfter(new Date(NOW + 60_000).toUTCString(), NOW), 60_000);
		assert.equal(parseRetryAfter("", NOW), null);
		assert.equal(parseRetryAfter(null, NOW), null);
	});
});
