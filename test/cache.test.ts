import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SharedCache } from "../src/cache.ts";

const NOW = Date.now();
const lim = { id: "session", label: "5h", short: "5h", scoped: false, left: 50, resetAt: NOW + 3600_000, windowMs: 18_000_000, obsAt: NOW };

function tmp(t: { after: (fn: () => void) => void }) {
	const dir = mkdtempSync(join(tmpdir(), "qf-cache-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("SharedCache", () => {
	it("stores per key with 0600 files and leaves no temp files", (t) => {
		const dir = tmp(t);
		const c = new SharedCache(dir);
		c.update("claude", () => ({ snap: { brand: "claude", limits: [lim] } }));
		c.update("chatgpt-abc", () => ({ snap: null, attemptAt: 1 }));
		assert.equal(c.read("claude")?.snap?.limits[0].left, 50);
		assert.equal(c.read("chatgpt-abc")?.attemptAt, 1, "different keys never overwrite each other");
		assert.deepEqual(readdirSync(dir).sort(), ["chatgpt-abc.json", "claude.json"]);
		assert.equal(statSync(join(dir, "claude.json")).mode & 0o777, 0o600);
	});

	it("rejects invalid, oversized and unknown data", (t) => {
		const dir = tmp(t);
		const c = new SharedCache(dir);
		writeFileSync(join(dir, "claude.json"), JSON.stringify({ snap: { brand: "claude", limits: [{ ...lim, left: 900 }, { ...lim, evil: "x" }] }, error: "raw text" }));
		const e = c.read("claude");
		assert.equal(e?.snap?.limits.length, 1);
		assert.equal((e?.snap?.limits[0] as any).evil, undefined);
		assert.equal(e?.error, undefined);
		writeFileSync(join(dir, "claude.json"), "x".repeat(100_000));
		assert.equal(c.read("claude"), undefined);
		writeFileSync(join(dir, "claude.json"), "{not json");
		assert.equal(c.read("claude"), undefined);
	});

	it("only writes what it can read back (bounded snapshot)", (t) => {
		const dir = tmp(t);
		const c = new SharedCache(dir);
		const many = Array.from({ length: 500 }, (_, i) => ({ ...lim, id: `x${i}`, label: "L".repeat(500) }));
		c.update("claude", () => ({ snap: { brand: "claude", limits: many }, attemptAt: 7 }));
		const e = c.read("claude");
		assert.equal(e?.attemptAt, 7, "coordination data survives");
		assert.equal(e?.snap?.limits.length, 12);
	});

	it("falls back to memory when the directory is not writable", (t) => {
		const dir = tmp(t);
		const blocked = join(dir, "file");
		writeFileSync(blocked, "");
		const c = new SharedCache(join(blocked, "sub"));
		c.update("a", () => ({ snap: null, attemptAt: 1 }));
		c.update("b", () => ({ snap: null, attemptAt: 2 }));
		assert.equal(c.broken, true);
		assert.equal(c.read("a")?.attemptAt, 1, "per-key memory entries");
		assert.equal(c.read("b")?.attemptAt, 2);
		assert.equal(c.claim("a", 1), true);
	});

	it("lets exactly one process win a claim slot", async (t) => {
		const dir = tmp(t);
		const worker = `
			import { SharedCache } from ${JSON.stringify(new URL("../src/cache.ts", import.meta.url).href)};
			const c = new SharedCache(${JSON.stringify(dir)});
			let wins = 0;
			for (let slot = 0; slot < 100; slot++) if (c.claim("k", slot)) wins++;
			process.stdout.write(String(wins));
		`;
		const run = () =>
			new Promise<number>((resolve, reject) => {
				const p = spawn(process.execPath, ["--input-type=module", "-e", worker], { stdio: ["ignore", "pipe", "inherit"] });
				let out = "";
				p.stdout.on("data", (d) => (out += d));
				p.on("exit", (code) => (code === 0 ? resolve(Number(out)) : reject(new Error(`exit ${code}`))));
			});
		const wins = await Promise.all([run(), run(), run(), run()]);
		assert.equal(
			wins.reduce((a, b) => a + b, 0),
			100,
			"each slot won exactly once",
		);
	});

	it("cleans up claims older than an hour", (t) => {
		const dir = tmp(t);
		const c = new SharedCache(dir);
		c.claim("k", 1);
		const old = new Date(Date.now() - 2 * 3600_000);
		utimesSync(join(dir, "k.1.claim"), old, old);
		c.claim("k", 2);
		c.claim("k", 3);
		assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".claim")).sort(), ["k.2.claim", "k.3.claim"]);
	});
});
