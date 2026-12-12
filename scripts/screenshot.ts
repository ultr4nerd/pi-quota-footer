/**
 * Renders the README screenshot: a mock pi window showing every footer state, drawn with the
 * real renderer and a real pi theme, then converted from ANSI to SVG.
 *
 *   node scripts/screenshot.ts [palette] > docs/screenshot.svg
 *   node scripts/screenshot.ts ultramarine --ansi   # preview in the terminal
 */
import { fileURLToPath } from "node:url";
// Internal pi module, used only by this dev script to get a real theme.
import { loadThemeFromPath } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { painterFor } from "../src/palette.ts";
import { type FooterInput, renderFooter, renderHeader } from "../src/render.ts";
import { DEFAULTS, type Palette } from "../src/settings.ts";
import type { Limit, Snapshot } from "../src/types.ts";

const palette = (process.argv[2] as Palette) || "ultramarine";
const ansiOnly = process.argv.includes("--ansi");
const W = 118;
const NOW = Date.UTC(2026, 0, 1, 12);
const H = 3600_000;

const themeFile = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent").replace(/index\.js$/, "modes/interactive/theme/dark.json"));
const theme = loadThemeFromPath(themeFile, "truecolor");
const p = painterFor(theme, palette);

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
const footer = (o: Partial<FooterInput>, width = W) =>
	renderFooter(width, { snap: null, noData: false, modelName: "Opus 5.5", contextPercent: 12, settings: DEFAULTS, now: NOW, ...o }, p);

const dim = (s: string) => theme.fg("dim", s);
const muted = (s: string) => theme.fg("muted", s);
const border = (w = W) => theme.fg("border", "─".repeat(w));
const caption = (title: string, note: string) => `${theme.fg("text", title)}  ${dim(note)}`;
const right = (s: string, width: number) => " ".repeat(W - width) + s;

const lines: string[] = [
	renderHeader(W, { cwd: "~/projects/acme-api", session: "fix-login-redirect", statuses: [], branch: "main" }, p),
	border(),
	`${theme.fg("accent", "›")} Refactor the auth middleware and add tests for the token refresh path`,
	"",
	border(),
	footer({ snap: claude(60, 2, 43, 31, 99), contextPercent: 12 }),
	"",
	"",
	caption("On pace", "fill reaches past the underlined cell: more quota left than time"),
	footer({ snap: claude(72, 1.5, 58, 80, 96), contextPercent: 34 }),
	"",
	caption("Burning fast", "the 5h fill stops short of the marker, and the weekly limit is getting low"),
	footer({ snap: claude(24, 4, 17, 60, 88), contextPercent: 76 }),
	"",
	caption("Nearly out", "red under 10% left; the context bar turns red at 95%"),
	footer({ snap: claude(6, 3, 41, 90, 99), contextPercent: 96 }),
	"",
	caption("ChatGPT", "5h and weekly windows, plus limit-reset credits"),
	footer({ snap: { ...claude(83, 4.6, 93, 114, 0), brand: "chatgpt", limits: claude(83, 4.6, 93, 114, 0).limits.slice(0, 2), extra: "2 resets" }, modelName: "GPT-6.1 Terra", contextPercent: 8.5 }),
	"",
	caption("Stale", "not updated for 30 minutes: dimmed, with a ?"),
	footer({ snap: claude(60, 2, 43, 31, 99, 45 * 60_000), contextPercent: 12 }),
	"",
	caption("Narrower terminals", "drops detail instead of wrapping"),
	...[100, 88, 66, 46].map((w) => right(footer({ snap: claude(60, 2, 43, 31, 99) }, w), w)),
];

if (ansiOnly) {
	process.stdout.write(lines.join("\n") + "\n");
	process.exit(0);
}

// ---------- ANSI → SVG ----------

const CW = 8.6; // cell width (px)
const LH = 21; // line height (px)
const PAD_X = 28;
const PAD_TOP = 58;
const PAD_BOTTOM = 28;
const BG = "#14161f";
const FG = "#d4d4d8";

const palette256 = (n: number): string => {
	const base = ["#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5", "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff"];
	if (n < 16) return base[n];
	if (n >= 232) {
		const v = 8 + (n - 232) * 10;
		return `rgb(${v},${v},${v})`;
	}
	const i = n - 16;
	const c = (x: number) => (x === 0 ? 0 : 55 + x * 40);
	return `rgb(${c(Math.floor(i / 36))},${c(Math.floor(i / 6) % 6)},${c(i % 6)})`;
};

interface Run {
	col: number;
	text: string;
	fg: string;
	dim: boolean;
	underline: boolean;
}

function parse(line: string): Run[] {
	const runs: Run[] = [];
	let fg = FG;
	let dimOn = false;
	let ul = false;
	let col = 0;
	let buf = "";
	let start = 0;
	const flush = () => {
		if (buf) runs.push({ col: start, text: buf, fg, dim: dimOn, underline: ul });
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
				if (c === 0) {
					fg = FG;
					dimOn = false;
					ul = false;
				} else if (c === 2) dimOn = true;
				else if (c === 22) dimOn = false;
				else if (c === 4) ul = true;
				else if (c === 24) ul = false;
				else if (c === 39) fg = FG;
				else if (c === 38 && codes[k + 1] === 2) {
					fg = `rgb(${codes[k + 2]},${codes[k + 3]},${codes[k + 4]})`;
					k += 4;
				} else if (c === 38 && codes[k + 1] === 5) {
					fg = palette256(codes[k + 2]);
					k += 2;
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
const width = Math.round(PAD_X * 2 + W * CW);
const height = PAD_TOP + lines.length * LH + PAD_BOTTOM;

let body = "";
lines.forEach((line, row) => {
	const y = PAD_TOP + row * LH + 15;
	for (const r of parse(line)) {
		if (!r.text.trim()) continue;
		// Position each cell explicitly so block glyphs line up regardless of the font.
		const chars = [...r.text];
		chars.forEach((ch, j) => {
			if (ch === " ") return;
			const x = PAD_X + (r.col + j) * CW;
			const op = r.dim ? ' opacity="0.55"' : "";
			if (ch === "▮") body += `<rect x="${(x + 1.6).toFixed(1)}" y="${y - 11}" width="${(CW - 3.2).toFixed(1)}" height="13" rx="1" fill="${r.fg}"${op}/>`;
			else if (ch === "─") body += `<rect x="${x.toFixed(1)}" y="${y - 5}" width="${CW.toFixed(1)}" height="1" fill="${r.fg}"${op}/>`;
			else body += `<text x="${x.toFixed(1)}" y="${y}" fill="${r.fg}"${op}>${esc(ch)}</text>`;
			if (r.underline) body += `<rect x="${(x + 1).toFixed(1)}" y="${y + 4}" width="${(CW - 2).toFixed(1)}" height="2" rx="1" fill="#ffffff"/>`;
		});
	}
});

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<defs>
<linearGradient id="bg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#191c27"/><stop offset="1" stop-color="${BG}"/></linearGradient>
</defs>
<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="url(#bg)" stroke="#2a2e3d"/>
<circle cx="24" cy="22" r="6" fill="#ff5f57"/><circle cx="44" cy="22" r="6" fill="#febc2e"/><circle cx="64" cy="22" r="6" fill="#28c840"/>
<text x="${width / 2}" y="26" fill="#6b7080" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif" font-size="12.5">pi — pi-quota-footer</text>
<g font-family="'JetBrains Mono', 'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', monospace" font-size="14">
${body}
</g>
</svg>
`;
process.stdout.write(svg);
