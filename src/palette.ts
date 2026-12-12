import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, parseColor } from "@earendil-works/pi-tui";
import type { Painter } from "./render.ts";
import type { Palette } from "./settings.ts";

interface Colors {
	levels: [Color, Color, Color, Color]; // ok, caution, low, critical
	context: Color; // context bar below the caution threshold
	model: Color;
}

// Catppuccin Mocha (dark) and Latte (light): green, yellow, peach, red, lavender, mauve.
const CATPPUCCIN = {
	dark: ["#a6e3a1", "#f9e2af", "#fab387", "#f38ba8", "#8f9bf0", "#cba6f7"],
	light: ["#40a02b", "#df8e1d", "#fe640b", "#d20f39", "#7287fd", "#8839ef"],
} as const;

function colorsFor(theme: Theme, palette: Palette): Colors {
	if (palette === "catppuccin") {
		const c = CATPPUCCIN[theme.appearance === "light" ? "light" : "dark"].map((h) => parseColor(h));
		return { levels: [c[0], c[1], c[2], c[3]], context: c[4], model: c[5] };
	}
	const t = theme.colors;
	return {
		levels: [t.success, t.warning, mixColors(t.warning, t.error, 0.5), t.error],
		context: t.mdLink,
		model: t.accent,
	};
}

const cache = new WeakMap<Theme, Map<Palette, Colors>>();

/** Painter for the active theme. Concrete colors are computed once per theme and palette. */
export function painterFor(theme: Theme, palette: Palette): Painter {
	let byPalette = cache.get(theme);
	if (!byPalette) cache.set(theme, (byPalette = new Map()));
	let c = byPalette.get(palette);
	if (!c) byPalette.set(palette, (c = colorsFor(theme, palette)));
	const colors = c;
	return {
		usage: (lvl, s) => theme.style(s, { fg: colors.levels[lvl] }),
		context: (lvl, s) => theme.style(s, { fg: lvl === 0 ? colors.context : colors.levels[lvl] }),
		model: (s) => theme.style(s, { fg: colors.model }),
		label: (s) => theme.fg("muted", s),
		dim: (s) => theme.fg("dim", s),
		underline: (s) => theme.underline(s),
	};
}
