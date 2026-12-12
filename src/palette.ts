import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Color, mixColors, parseColor } from "@earendil-works/pi-tui";
import type { Painter } from "./render.ts";
import type { Palette } from "./settings.ts";

interface Colors {
	levels: [Color, Color, Color, Color]; // ok, caution, low, critical
	context: Color; // context bar below the caution threshold
	model: Color;
}

// Catppuccin-inspired: Mocha on dark themes, Latte on light ones.
// green, yellow, peach, red, blue-lavender, mauve.
const CATPPUCCIN_HEX = {
	dark: ["#a6e3a1", "#f9e2af", "#fab387", "#f38ba8", "#8f9bf0", "#cba6f7"],
	light: ["#40a02b", "#df8e1d", "#fe640b", "#d20f39", "#7287fd", "#8839ef"],
} as const;
// Ultramarine: the Hermes Agent hues (#00f279, #f2f200, #f27900, #f20000, #0000f2, #7900f2),
// mixed 40% with white on dark themes and darkened on light ones. Same roles as above.
const ULTRAMARINE_HEX = {
	dark: ["#66f7af", "#f7f766", "#f7af66", "#f76666", "#8585f9", "#af66f7"],
	light: ["#009149", "#919100", "#c27900", "#c20000", "#0000f2", "#6100c2"],
} as const;
const fixed = {
	catppuccin: {
		dark: CATPPUCCIN_HEX.dark.map((h) => parseColor(h)),
		light: CATPPUCCIN_HEX.light.map((h) => parseColor(h)),
	},
	ultramarine: {
		dark: ULTRAMARINE_HEX.dark.map((h) => parseColor(h)),
		light: ULTRAMARINE_HEX.light.map((h) => parseColor(h)),
	},
};

/**
 * Colors are derived on each call (cheap): pi can update a theme's concrete colors in place,
 * e.g. when the terminal reports its default colors.
 */
function colorsFor(theme: Theme, palette: Palette): Colors {
	if (palette !== "theme") {
		const c = fixed[palette][theme.appearance === "light" ? "light" : "dark"];
		return { levels: [c[0], c[1], c[2], c[3]], context: c[4], model: c[5] };
	}
	const t = theme.colors;
	return {
		levels: [t.success, t.warning, mixColors(t.warning, t.error, 0.5), t.error],
		context: t.mdLink,
		model: t.accent,
	};
}

/** Painter for the active theme and palette. */
export function painterFor(theme: Theme, palette: Palette): Painter {
	const colors = colorsFor(theme, palette);
	return {
		usage: (lvl, s) => theme.style(s, { fg: colors.levels[lvl] }),
		context: (lvl, s) => theme.style(s, { fg: lvl === 0 ? colors.context : colors.levels[lvl] }),
		model: (s) => theme.style(s, { fg: colors.model }),
		label: (s) => theme.fg("muted", s),
		dim: (s) => theme.fg("dim", s),
		// Raw SGR so the pace marker never depends on the color library's detected level.
		underline: (s) => `\x1b[4m${s}\x1b[24m`,
	};
}
