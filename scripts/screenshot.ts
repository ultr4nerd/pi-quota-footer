/**
 * Renders the README image: pi's bottom area followed by each footer state, as plain terminal
 * output. Footer lines come from the real renderer and a real pi theme (mock data).
 *
 *   node scripts/screenshot.ts [palette] > docs/screenshot.svg
 *   rsvg-convert -z 2 docs/screenshot.svg -o docs/screenshot.png
 *
 * Font: Geist Mono (falls back to other monospace fonts).
 */
import { fileURLToPath } from "node:url";
// Internal pi module, used only by this dev script to get a real theme.
import { loadThemeFromPath } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { painterFor } from "../src/palette.ts";
import { type FooterInput, renderFooter, renderHeader } from "../src/render.ts";
import { DEFAULTS, type Palette } from "../src/settings.ts";
import type { Limit, Snapshot } from "../src/types.ts";

const palette = (process.argv[2] as Palette) || "ultramarine";
const NOW = Date.UTC(2026, 0, 1, 12);
const H = 3600_000;

const themeFile = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent").replace(/index\.js$/, "modes/interactive/theme/dark.json"));
const theme = loadThemeFromPath(themeFile, "truecolor");
const p = painterFor(theme, palette);

// ---------- mock data ----------

const lim = (id: string, label: string, left: number, resetIn: number, windowH: number, scoped = false, obsAgo = 0): Limit => ({
	id,
	label,
	short: scoped ? label[0] : label,
	scoped,
	left,
	resetAt: NOW + resetIn * H,
	windowMs: windowH * H,
	obsAt: NOW - obsAgo,
});
const claude = (s: number, sr: number, w: number, wr: number, f: number, obsAgo = 0): Snapshot => ({
	brand: "claude",
	limits: [lim("session", "5h", s, sr, 5, false, obsAgo), lim("weekly", "7d", w, wr, 168, false, obsAgo), lim("weekly:fable", "Fable", f, wr, 168, true, obsAgo)],
});
const chatgpt: Snapshot = { brand: "chatgpt", limits: [lim("w18000", "5h", 83, 4.6, 5), lim("w604800", "7d", 93, 114, 168)], extra: "2 resets" };
const footer = (o: Partial<FooterInput>, width: number) =>
	renderFooter(width, { snap: null, noData: false, modelName: "Opus 5.5", contextPercent: 12, settings: DEFAULTS, now: NOW, ...o }, p).replace(/^ +/, "");

// ---------- ANSI → SVG ----------

const FONT = 13.5;
const CW = FONT * 0.6; // Geist Mono advance
const MONO = "'Geist Mono', 'JetBrains Mono', 'SF Mono', Menlo, monospace";
const DEFAULT_FG = "#dfe1e6";

interface Run {
	col: number;
	text: string;
	fg: string;
	dim: boolean;
	underline: boolean;
}

function parse(line: string): Run[] {
	const runs: Run[] = [];
	let fg = DEFAULT_FG;
	let dim = false;
	let ul = false;
	let col = 0;
	let buf = "";
	let start = 0;
	const flush = () => {
		if (buf) runs.push({ col: start, text: buf, fg, dim, underline: ul });
		buf = "";
		start = col;
	};
	for (let i = 0; i < line.length; ) {
		if (line[i] === "\x1b" && line[i + 1] === "[") {
			const end = line.indexOf("m", i);
			const codes = line.slice(i + 2, end).split(";").map(Number);
			flush();
			for (let k = 0; k < codes.length; k++) {
				const c = codes[k];
				if (c === 0) [fg, dim, ul] = [DEFAULT_FG, false, false];
				else if (c === 2) dim = true;
				else if (c === 22) dim = false;
				else if (c === 4) ul = true;
				else if (c === 24) ul = false;
				else if (c === 39) fg = DEFAULT_FG;
				else if (c === 38 && codes[k + 1] === 2) {
					fg = `rgb(${codes[k + 2]},${codes[k + 3]},${codes[k + 4]})`;
					k += 4;
				}
			}
			i = end + 1;
			continue;
		}
		const ch = String.fromCodePoint(line.codePointAt(i)!);
		buf += ch;
		col++;
		i += ch.length;
	}
	flush();
	return runs;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const plainText = (line: string) => parse(line).reduce((s, r) => s + " ".repeat(Math.max(0, r.col - s.length)) + r.text, "");
const fgOf = (ansi: string) => parse(ansi)[0]?.fg ?? DEFAULT_FG;

/** Draw an ANSI line with its first cell at (x, baseline y). Bars become rounded cells. */
function drawLine(line: string, x: number, y: number): string {
	let out = "";
	for (const r of parse(line)) {
		const op = r.dim ? ' opacity="0.6"' : "";
		let seg = "";
		let segCol = r.col;
		const flushSeg = (col: number) => {
			if (seg.trim()) out += `<text x="${(x + segCol * CW).toFixed(1)}" y="${y}" fill="${r.fg}"${op} xml:space="preserve">${esc(seg)}</text>`;
			seg = "";
			segCol = col;
		};
		[...r.text].forEach((ch, j) => {
			const col = r.col + j;
			const cx = x + col * CW;
			if (ch === "▮" || ch === "─") {
				flushSeg(col + 1);
				if (ch === "▮") out += `<rect x="${(cx + 1.4).toFixed(1)}" y="${y - 10.5}" width="${(CW - 2.8).toFixed(1)}" height="12" rx="1.6" fill="${r.fg}"${op}/>`;
				else out += `<rect x="${cx.toFixed(1)}" y="${y - 4.5}" width="${(CW + 0.2).toFixed(1)}" height="1" fill="${r.fg}" opacity="0.5"/>`;
				if (r.underline) out += `<rect x="${(cx + 1.4).toFixed(1)}" y="${y + 3.5}" width="${(CW - 2.8).toFixed(1)}" height="1.5" fill="${DEFAULT_FG}"/>`;
				return;
			}
			if (!seg) segCol = col;
			seg += ch;
		});
		flushSeg(0);
	}
	return out;
}

// ---------- layout: a plain terminal, nothing else ----------

const COLS = 112;
const LH = 22;
const PAD_X = 22;
const PAD_Y = 20;
const BG = "#101218";

const caption = (name: string) => theme.fg("dim", name);
const states: [string, string][] = [
	["on pace", footer({ snap: claude(72, 1.5, 58, 80, 96), contextPercent: 21 }, COLS)],
	["burning fast", footer({ snap: claude(24, 4, 17, 60, 88), contextPercent: 76 }, COLS)],
	["nearly out", footer({ snap: claude(6, 3, 41, 90, 99), contextPercent: 96 }, COLS)],
	["chatgpt", footer({ snap: chatgpt, modelName: "GPT-6.1 Terra", contextPercent: 8.5 }, COLS)],
	["stale", footer({ snap: claude(60, 2, 43, 31, 99, 45 * 60_000) }, COLS)],
	["narrow", footer({ snap: claude(60, 2, 43, 31, 99) }, 66)],
];

const rightAlign = (line: string) => " ".repeat(Math.max(0, COLS - plainText(line).length)) + line;
const lines: string[] = [
	renderHeader(COLS, { cwd: "~/projects/acme-api", session: "fix-token-refresh", statuses: [], branch: "main" }, p),
	theme.fg("border", "─".repeat(COLS)),
	"",
	theme.fg("border", "─".repeat(COLS)),
	rightAlign(footer({ snap: claude(60, 2, 43, 31, 99), contextPercent: 34 }, COLS)),
	"",
	"",
];
for (const [name, line] of states) {
	lines.push(caption(name));
	lines.push(line);
	lines.push("");
}
lines.pop();

const width = Math.round(PAD_X * 2 + COLS * CW);
const height = PAD_Y * 2 + lines.length * LH;
let body = "";
lines.forEach((l, i) => (body += drawLine(l, PAD_X, PAD_Y + i * LH + 15)));
// Editor cursor on the empty prompt line.
body += `<rect x="${PAD_X}" y="${PAD_Y + 2 * LH + 3}" width="${CW.toFixed(1)}" height="16" fill="#dfe1e6" opacity="0.85"/>`;

process.stdout.write(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<rect width="${width}" height="${height}" rx="8" fill="${BG}"/>
<g font-family="${MONO}" font-size="${FONT}">${body}</g>
</svg>
`);
