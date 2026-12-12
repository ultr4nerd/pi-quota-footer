/**
 * Renders the README image: a mock pi session with the footer, callouts, and a card showing
 * every state. Footer lines come from the real renderer and a real pi theme (mock data).
 *
 *   node scripts/screenshot.ts [palette] > docs/screenshot.svg
 *   rsvg-convert -z 2 docs/screenshot.svg -o docs/screenshot.png
 *
 * Fonts: Geist and Geist Mono (falls back to system fonts).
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
const SANS = "Geist, Inter, -apple-system, 'Segoe UI', sans-serif";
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
				if (r.underline) out += `<rect x="${(cx + 0.6).toFixed(1)}" y="${y + 4}" width="${(CW - 1.2).toFixed(1)}" height="2.2" rx="1.1" fill="#ffffff"/>`;
				return;
			}
			if (!seg) segCol = col;
			seg += ch;
		});
		flushSeg(0);
	}
	return out;
}

// ---------- layout ----------

const W = 1280;
const M = 56; // outer margin
const WIN_X = M;
const WIN_W = W - 2 * M;
const PAD = 26; // inside the window
const COLS = Math.floor((WIN_W - 2 * PAD) / CW);
const LH = 23;

let svg = "";
const add = (s: string) => (svg += s + "\n");
const text = (x: number, y: number, s: string, o: { size?: number; fill?: string; weight?: number; family?: string; anchor?: string; spacing?: number; opacity?: number } = {}) =>
	`<text x="${x}" y="${y}" font-family="${o.family ?? SANS}" font-size="${o.size ?? 14}" font-weight="${o.weight ?? 400}" fill="${o.fill ?? "#e6e7ee"}"${o.anchor ? ` text-anchor="${o.anchor}"` : ""}${o.spacing ? ` letter-spacing="${o.spacing}"` : ""}${o.opacity ? ` opacity="${o.opacity}"` : ""}>${esc(s)}</text>`;

// Title
let y = 74;
add(text(M, y, "pi-quota-footer", { size: 30, weight: 650, spacing: -0.6 }));
add(text(M, y + 28, "Your Claude and ChatGPT quota, your pace, and your context window, right in pi's footer.", { size: 15.5, fill: "#9aa0b4" }));
y += 62;

// Hero window
const heroLines: string[] = [
	renderHeader(COLS, { cwd: "~/projects/acme-api", session: "fix-token-refresh", statuses: [], branch: "main" }, p),
	"",
	`${theme.fg("accent", "›")} ${theme.fg("text", "Add tests for the token refresh path and fix the flaky one")}`,
	"",
	theme.fg("text", "Running the auth suite first to see what fails."),
	`${theme.fg("accent", "●")} ${theme.fg("text", "bash")} ${theme.fg("dim", "npm test -- auth")}`,
	`  ${theme.fg("success", "✓ 41 passed")}  ${theme.fg("error", "✗ 1 failed")}  ${theme.fg("dim", "token-refresh.test.ts:88  expected 200, got 401")}`,
	theme.fg("text", "The refresh test races the clock. Pinning the timer fixes it; all 42 tests pass now."),
	"",
];
const heroFooter = footer({ snap: claude(60, 2, 43, 31, 99), contextPercent: 34 }, COLS);
const TITLE_H = 40;
const editorTop = TITLE_H + PAD - 6 + heroLines.length * LH;
const footerRowY = editorTop + 3 * LH; // border, editor, border
const WIN_H = footerRowY + LH + PAD - 4;
const winY = y;

add(`<g filter="url(#shadow)"><rect x="${WIN_X}" y="${winY}" width="${WIN_W}" height="${WIN_H}" rx="14" fill="#11131b"/></g>`);
add(`<rect x="${WIN_X + 0.5}" y="${winY + 0.5}" width="${WIN_W - 1}" height="${WIN_H - 1}" rx="14" fill="none" stroke="#ffffff" stroke-opacity="0.08"/>`);
add(`<path d="M${WIN_X} ${winY + TITLE_H} h${WIN_W}" stroke="#ffffff" stroke-opacity="0.06"/>`);
for (const [i, c] of ["#ff5f57", "#febc2e", "#28c840"].entries()) add(`<circle cx="${WIN_X + 22 + i * 20}" cy="${winY + 20}" r="6" fill="${c}"/>`);
add(text(WIN_X + WIN_W / 2, winY + 25, "pi  —  ~/projects/acme-api", { size: 12.5, fill: "#6e7387", anchor: "middle" }));

const tx = WIN_X + PAD;
add(`<g font-family="${MONO}" font-size="${FONT}">`);
heroLines.forEach((l, i) => add(drawLine(l, tx, winY + TITLE_H + PAD - 6 + i * LH + 15)));
const ey = winY + editorTop + 15;
add(drawLine(theme.fg("border", "─".repeat(COLS)), tx, ey));
add(`<rect x="${tx}" y="${ey + LH - 12}" width="${CW}" height="16" rx="1.5" fill="#dfe1e6" opacity="0.9"/>`);
add(drawLine(theme.fg("border", "─".repeat(COLS)), tx, ey + 2 * LH));
const footerPlain = plainText(heroFooter);
const footerX = tx + (COLS - footerPlain.length) * CW; // right-aligned like the real footer
const fy = winY + footerRowY + 15;
add(drawLine(heroFooter, footerX, fy));
add(`</g>`);

// Callouts under the footer
const runs = parse(heroFooter);
const markerCol = runs.find((r) => r.underline)?.col ?? 0;
const colOf = (needle: string, from = 0) => footerPlain.indexOf(needle, from);
// [column, label, row, anchor]
const callouts: [number, string, number, string][] = [
	[markerCol + 0.5, "pace marker: where you'd be at an even pace", 2, "middle"],
	[colOf("60%") + 1, "quota left", 0, "end"],
	[colOf("2h00m") + 2, "resets in", 1, "start"],
	[colOf("Fable") + 2, "per-model weekly limit", 0, "middle"],
	[colOf("34%") + 1, "context used", 0, "end"],
];
const calloutTop = winY + WIN_H + 10;
for (const [col, label, row, anchor] of callouts) {
	const cx = footerX + col * CW;
	const ly = calloutTop + 22 + row * 24;
	const tx = anchor === "end" ? cx + 4 : anchor === "start" ? cx - 4 : cx;
	add(`<path d="M${cx.toFixed(1)} ${fy + 9} V${ly - 13}" stroke="#ffffff" stroke-opacity="0.22" stroke-dasharray="2 3"/>`);
	add(`<circle cx="${cx.toFixed(1)}" cy="${fy + 9}" r="2" fill="#ffffff" fill-opacity="0.5"/>`);
	add(text(tx, ly, label, { size: 12.5, fill: "#a7adc2", anchor }));
}
y = calloutTop + 22 + 2 * 24 + 34;

// States card
interface State {
	name: string;
	note: string;
	color: string;
	lines: string[];
}
const lvl = (n: 0 | 1 | 2 | 3) => fgOf(p.usage(n, "x"));
const LINE_W = 104;
const states: State[] = [
	{ name: "On pace", note: "Every fill reaches past its marker: more quota left than time.", color: lvl(0), lines: [footer({ snap: claude(72, 1.5, 58, 80, 96), contextPercent: 21 }, LINE_W)] },
	{ name: "Burning fast", note: "The 5h fill stops short of its marker; the weekly limit is low.", color: lvl(1), lines: [footer({ snap: claude(24, 4, 17, 60, 88), contextPercent: 76 }, LINE_W)] },
	{ name: "Nearly out", note: "Red under 10% left. The context bar turns red at 95%.", color: lvl(3), lines: [footer({ snap: claude(6, 3, 41, 90, 99), contextPercent: 96 }, LINE_W)] },
	{ name: "ChatGPT", note: "5h and weekly windows, plus limit-reset credits.", color: fgOf(p.model("x")), lines: [footer({ snap: chatgpt, modelName: "GPT-6.1 Terra", contextPercent: 8.5 }, LINE_W)] },
	{ name: "Stale", note: "Not updated for 30 minutes: dimmed, marked with ?", color: "#7e888e", lines: [footer({ snap: claude(60, 2, 43, 31, 99, 45 * 60_000) }, LINE_W)] },
	{
		name: "Narrow terminals",
		note: "Drops detail instead of wrapping.",
		color: fgOf(p.context(0, "x")),
		lines: [88, 66, 46].map((w) => footer({ snap: claude(60, 2, 43, 31, 99) }, w)),
	},
];

const CARD_X = M;
const CARD_W = WIN_W;
const ROW_PAD = 18;
const LEFT_W = 280;
const wrap = (note: string, max = 36) => {
	const out: string[] = [""];
	for (const w of note.split(" ")) {
		if ((out[out.length - 1] + " " + w).trim().length > max) out.push(w);
		else out[out.length - 1] = (out[out.length - 1] + " " + w).trim();
	}
	return out;
};
const rowHeights = states.map((s) => Math.max(s.lines.length * LH - 4, 22 + wrap(s.note).length * 17) + ROW_PAD);
const legendH = 70;
const CARD_H = 58 + rowHeights.reduce((a, b) => a + b, 0) + legendH;
add(`<rect x="${CARD_X}" y="${y}" width="${CARD_W}" height="${CARD_H}" rx="14" fill="#ffffff" fill-opacity="0.035" stroke="#ffffff" stroke-opacity="0.07"/>`);
add(text(CARD_X + PAD, y + 38, "EVERY STATE", { size: 12, weight: 600, fill: "#7f86a0", spacing: 1.6 }));
let ry = y + 58;
states.forEach((s, i) => {
	if (i > 0) add(`<path d="M${CARD_X + PAD} ${ry - ROW_PAD / 2} h${CARD_W - 2 * PAD}" stroke="#ffffff" stroke-opacity="0.05"/>`);
	add(`<circle cx="${CARD_X + PAD + 5}" cy="${ry + 11}" r="5" fill="${s.color}"/>`);
	add(text(CARD_X + PAD + 20, ry + 16, s.name, { size: 15, weight: 600 }));
	wrap(s.note).forEach((l, j) => add(text(CARD_X + PAD + 20, ry + 36 + j * 17, l, { size: 12.5, fill: "#8d93a8" })));
	add(`<g font-family="${MONO}" font-size="${FONT}">`);
	s.lines.forEach((l, j) => add(drawLine(l, CARD_X + PAD + LEFT_W, ry + 16 + j * LH)));
	add(`</g>`);
	ry += rowHeights[i];
});

// Legend
const ly = ry + 14;
add(`<path d="M${CARD_X + PAD} ${ry - ROW_PAD / 2 + 4} h${CARD_W - 2 * PAD}" stroke="#ffffff" stroke-opacity="0.05"/>`);
const chips = (x: number, title: string, items: [string, string][]) => {
	add(text(x, ly + 4, title, { size: 12, weight: 600, fill: "#7f86a0", spacing: 1.2 }));
	let cx = x;
	for (const [color, label] of items) {
		add(`<rect x="${cx}" y="${ly + 18}" width="12" height="12" rx="3" fill="${color}"/>`);
		add(text(cx + 19, ly + 28.5, label, { size: 12.5, fill: "#b3b8ca" }));
		cx += 19 + label.length * 7.1 + 22;
	}
};
chips(CARD_X + PAD, "QUOTA LEFT", [
	[lvl(0), "30% +"],
	[lvl(1), "20–30%"],
	[lvl(2), "10–20%"],
	[lvl(3), "under 10%"],
]);
const ctx = (n: 0 | 1 | 2 | 3) => fgOf(p.context(n, "x"));
chips(CARD_X + CARD_W / 2, "CONTEXT USED", [
	[ctx(0), "under 70%"],
	[ctx(1), "70–85%"],
	[ctx(2), "85–95%"],
	[ctx(3), "95% +"],
]);

const HEIGHT = y + CARD_H + M;

process.stdout.write(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${HEIGHT}" viewBox="0 0 ${W} ${HEIGHT}">
<defs>
<radialGradient id="glow1" cx="0.15" cy="0" r="0.9"><stop offset="0" stop-color="#3b2f8f" stop-opacity="0.55"/><stop offset="1" stop-color="#3b2f8f" stop-opacity="0"/></radialGradient>
<radialGradient id="glow2" cx="1" cy="0.35" r="0.7"><stop offset="0" stop-color="#0f6b5a" stop-opacity="0.35"/><stop offset="1" stop-color="#0f6b5a" stop-opacity="0"/></radialGradient>
<filter id="shadow" x="-10%" y="-10%" width="120%" height="130%"><feDropShadow dx="0" dy="18" stdDeviation="22" flood-color="#000" flood-opacity="0.55"/></filter>
</defs>
<rect width="${W}" height="${HEIGHT}" rx="18" fill="#0a0b10"/>
<rect width="${W}" height="${HEIGHT}" rx="18" fill="url(#glow1)"/>
<rect width="${W}" height="${HEIGHT}" rx="18" fill="url(#glow2)"/>
${svg}</svg>
`);
