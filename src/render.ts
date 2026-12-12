import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { FooterSettings } from "./settings.ts";
import type { Snapshot } from "./types.ts";
import { clampPct, contextLevel, countdown, isStale, paceCell, plain, statusText, usageLevel } from "./util.ts";

/** Styling hooks so layout stays independent of themes (and testable). */
export interface Painter {
	usage(level: 0 | 1 | 2 | 3, s: string): string;
	context(level: 0 | 1 | 2 | 3, s: string): string;
	model(s: string): string;
	label(s: string): string;
	dim(s: string): string;
	underline(s: string): string;
}

interface Tier {
	bars: number; // cells per usage bar, 0 = none
	scopedBars: boolean;
	resets: boolean;
	extra: boolean; // e.g. ChatGPT reset credits
	short: boolean;
	usage: boolean;
	ctxBar: boolean;
}

/** Richest to most compact. The first tier that fits the width wins. */
export function buildTiers(s: Pick<FooterSettings, "barCells" | "showResets" | "showContextBar">): Tier[] {
	const full = s.barCells;
	const half = Math.max(3, Math.ceil(full / 2));
	const r = s.showResets;
	const c = s.showContextBar;
	return [
		{ bars: full, scopedBars: true, resets: r, extra: true, short: false, usage: true, ctxBar: c },
		{ bars: full, scopedBars: false, resets: r, extra: true, short: false, usage: true, ctxBar: c },
		{ bars: half, scopedBars: false, resets: r, extra: true, short: false, usage: true, ctxBar: c },
		{ bars: 0, scopedBars: false, resets: r, extra: true, short: false, usage: true, ctxBar: false },
		{ bars: 0, scopedBars: false, resets: false, extra: false, short: true, usage: true, ctxBar: false },
		{ bars: 0, scopedBars: false, resets: false, extra: false, short: true, usage: false, ctxBar: false },
	];
}

const CELL = "▮";
const CONTEXT_CELLS = 10;

export interface FooterInput {
	snap: Snapshot | null;
	/** A subscription is active but nothing could be loaded yet. */
	noData: boolean;
	/** Show every window as stale (e.g. the login used for usage has expired). */
	staleAll?: boolean;
	modelName: string;
	/** Context usage percent, null if unknown; undefined if not available at all. */
	contextPercent: number | null | undefined;
	settings: Pick<FooterSettings, "barCells" | "showResets" | "showContextBar">;
	now: number;
}

function usageText(input: FooterInput, tier: Tier, p: Painter): string {
	if (!tier.usage) return "";
	const { snap, now } = input;
	if (!snap?.limits.length) return input.noData ? p.dim("usage: no data") : "";
	let anyStale = false;
	const parts = snap.limits.map((l) => {
		const stale = !!input.staleAll || isStale(l, now);
		anyStale ||= stale;
		const paint = (s: string) => (stale ? p.dim(s) : p.usage(usageLevel(l.left), s));
		const cells = l.scoped && !tier.scopedBars ? 0 : tier.bars;
		const filled = Math.round((l.left / 100) * cells);
		const marker = stale ? null : paceCell(l, cells, now);
		let bar = "";
		for (let i = 0; i < cells; i++) {
			const cell = i < filled ? paint(CELL) : p.dim(CELL);
			bar += i === marker ? p.underline(cell) : cell;
		}
		const cd = tier.resets ? countdown(l.resetAt, now) : "";
		return (
			p.label(plain(tier.short ? l.short : l.label)) +
			(bar ? ` ${bar}` : "") +
			" " +
			paint(`${Math.floor(l.left)}%`) +
			(cd ? p.dim(` ${cd}`) : "")
		);
	});
	const extra = tier.extra && snap.extra ? p.dim(`  ${plain(snap.extra)}`) : "";
	return parts.join("  ") + extra + (anyStale ? p.dim(" ?") : "");
}

function contextText(pct: number | null | undefined, withBar: boolean, p: Painter): string {
	if (pct === undefined) return "";
	if (pct === null) return p.dim("?%");
	const v = clampPct(pct);
	const lvl = contextLevel(v);
	const label = p.context(lvl, `${v < 10 ? +v.toFixed(1) : Math.round(v)}%`);
	if (!withBar) return label;
	const filled = v > 0 ? Math.max(1, Math.round((v / 100) * CONTEXT_CELLS)) : 0;
	return p.context(lvl, CELL.repeat(filled)) + p.dim(CELL.repeat(CONTEXT_CELLS - filled)) + " " + label;
}

/** One right-aligned footer line that always fits `width`. */
export function renderFooter(width: number, input: FooterInput, p: Painter): string {
	if (width <= 0) return "";
	const avail = Math.max(0, width - 1);
	const name = plain(input.modelName);
	for (const tier of buildTiers(input.settings)) {
		const usage = usageText(input, tier, p);
		const ctx = contextText(input.contextPercent, tier.ctxBar, p);
		const model = p.model(name) + (ctx ? (tier.ctxBar ? " " : "  ") + ctx : "");
		const line = usage ? usage + p.dim("  │ ") + model : model;
		const w = visibleWidth(line);
		if (w <= avail) return " ".repeat(avail - w) + line;
	}
	// Very narrow: keep the context %, shorten the model name.
	const ctx = contextText(input.contextPercent, false, p);
	const room = Math.max(0, width - (ctx ? visibleWidth(ctx) + 2 : 0));
	const shortName = room > 0 ? p.model(truncateToWidth(name, room, "…")) : "";
	return truncateToWidth(shortName + (ctx ? (shortName ? "  " : "") + ctx : ""), width);
}

export interface HeaderInput {
	/** Already shortened (e.g. "~/project"). */
	cwd: string;
	session?: string;
	/** Extension status texts (may contain SGR styling). */
	statuses: string[];
	branch?: string | null;
}

/**
 * Path • session on the left; statuses and git branch on the right. Always fits `width`.
 * Priority when space runs out: branch, then the full path, then extension statuses.
 */
export function renderHeader(width: number, input: HeaderInput, p: Painter): string {
	if (width <= 0) return "";
	const leftPlain = plain(input.cwd) + (input.session ? ` • ${plain(input.session)}` : "");
	const branch = input.branch ? p.dim(plain(input.branch)) : "";
	const statuses = input.statuses.map(statusText).filter((s) => s.trim()).map((s) => p.dim(s));
	const full = [...statuses, branch].filter(Boolean).join("  ");
	const compose = (right: string, truncate: boolean): string | null => {
		const rw = visibleWidth(right);
		const room = width - rw - (right ? 2 : 0);
		if (room < 0) return null;
		if (!truncate && visibleWidth(leftPlain) > room) return null;
		if (truncate && right && room < Math.min(12, visibleWidth(leftPlain))) return null;
		const left = p.dim(truncateToWidth(leftPlain, room, "…"));
		return left + " ".repeat(Math.max(0, width - visibleWidth(left) - rw)) + right;
	};
	return (
		compose(full, false) ??
		compose(branch, false) ??
		compose(branch, true) ??
		truncateToWidth(p.dim(leftPlain), width, "…")
	);
}
