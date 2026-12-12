export type Palette = "theme" | "catppuccin" | "ultramarine";
const PALETTES: readonly Palette[] = ["theme", "catppuccin", "ultramarine"];

export interface FooterSettings {
	/** "theme" follows the active pi theme; "catppuccin" uses Catppuccin Mocha/Latte; "ultramarine" uses Hermes Agent hues. */
	palette: Palette;
	/** Cells per usage bar at full width (3–20). */
	barCells: number;
	/** Show time until each window resets. */
	showResets: boolean;
	/** Show a bar next to the context percentage. */
	showContextBar: boolean;
	/** Show the path / session / git line above the editor. */
	showPathLine: boolean;
	/**
	 * Read the Codex CLI login (~/.codex/auth.json) to show ChatGPT usage. Off by default.
	 * Only honored from the global settings file, never from project settings.
	 */
	codexFallback: boolean;
}

export const DEFAULTS: FooterSettings = {
	palette: "theme",
	barCells: 10,
	showResets: true,
	showContextBar: true,
	showPathLine: true,
	codexFallback: false,
};

export const SETTINGS_KEY = "quotaFooter";

/**
 * @param merged  `quotaFooter` from pi's merged (global + project) settings
 * @param global  `quotaFooter` from the global settings file only
 */
export function resolveSettings(merged: unknown, global: unknown): FooterSettings {
	const m = (merged && typeof merged === "object" ? merged : {}) as Record<string, unknown>;
	const g = (global && typeof global === "object" ? global : {}) as Record<string, unknown>;
	const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
	const cells = typeof m.barCells === "number" && Number.isInteger(m.barCells) ? Math.max(3, Math.min(20, m.barCells)) : DEFAULTS.barCells;
	return {
		palette: PALETTES.includes(m.palette as Palette) ? (m.palette as Palette) : DEFAULTS.palette,
		barCells: cells,
		showResets: bool(m.showResets, DEFAULTS.showResets),
		showContextBar: bool(m.showContextBar, DEFAULTS.showContextBar),
		showPathLine: bool(m.showPathLine, DEFAULTS.showPathLine),
		codexFallback: g.codexFallback === true, // global only
	};
}
