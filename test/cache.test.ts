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
		c.transact("claude", () => ({ snap: { brand: "claude", limits: [lim] } }));
		c.transact("chatgpt-abc", () => ({ snap: null, attemptAt: 1 }));
		assert.equal(c.read("claude")?.snap?.limits[0].left, 50);
		assert.equal(c.read("chatgpt-abc")?.attemptAt, 1, "different keys never overwrite each other");
		assert.deepEqual(readdirSync(dir).sort(), ["chatgpt-abc.json", "claude.json"]);
		assert.equal(statSync(join(dir, "claude.json")).mode & 0o777, 0o600);
	});

	it("rejects invalid, oversized and unknown data", (t) => {
		const dir = tmp(t);
		const c = new SharedCache(dir);
		writeFileSync(join(dir, "claude.json"), JSON.stringify({ snap: { brand: "claude", limits: [{ ...lim, left: 900 }, { ...lim, evil: "x" }] }, error: "raw text", leaseToken: 5 }));
		const e = c.read("claude");
		assert.equal(e?.snap?.limits.length, 1);
		assert.equal((e?.snap?.limits[0] as any).evil, undefined);
		assert.equal(e?.error, undefined);
		writeFileSync(join(dir, "claude.json"), "x".repeat(100_000));
		assert.equal(c.read("claude"), undefined);
		writeFileSync(join(dir, "claude.json"), "{not json");
		assert.equal(c.read("claude"), undefined);
	});

	it("is exclusive across processes", async (t) => {
		const dir = tmp(t);
		const worker = `
			import { SharedCache } from ${JSON.stringify(new URL("../src/cache.ts", import.meta.url).href)};
			const c = new SharedCache(${JSON.stringify(dir)});
			let wins = 0;
			for (let i = 0; i < 200; i++) {
				try {
					c.transact("k", (prev) => ({ snap: null, attemptAt: (prev?.attemptAt ?? 0) + 1 }));
					wins++;
				} catch {}
			}
			process.stdout.write(String(wins));
		`;
		const run = () =>
			new Promise<number>((resolve, reject) => {
				const p = spawn(process.execPath, ["--input-type=module", "-e", worker], { stdio: ["ignore", "pipe", "inherit"] });
				let out = "";
				p.stdout.on("data", (d) => (out += d));
				p.on("exit", (code) => (code === 0 ? resolve(Number(out)) : reject(new Error(`exit ${code}`))));
			});
		const wins = await Promise.all([run(), run(), run()]);
		const total = wins.reduce((a, b) => a + b, 0);
		assert.equal(new SharedCache(dir).read("k")?.attemptAt, total, "no lost increments");
	});

	it("waits for a held lock and breaks a stale one", (t) => {
		const dir = tmp(t);
		const c = new SharedCache(dir);
		c.transact("k", () => ({ snap: null }));
		const lock = join(dir, "k.json.lock");
		writeFileSync(lock, "");
		assert.throws(() => c.transact("k", () => ({ snap: null, attemptAt: 2 })), /busy/);
		const old = new Date(Date.now() - 10_000);
		utimesSync(lock, old, old);
		c.transact("k", () => ({ snap: null, attemptAt: 3 }));
		assert.equal(c.read("k")?.attemptAt, 3);
	});
});
