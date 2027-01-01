/**
 * Skill filter picker and list text.
 * Import only @earendil-works/pi-tui. Visibility rules and saving arrive as callbacks.
 */
import {
	type Component,
	CURSOR_MARKER,
	decodePrintableKey,
	fuzzyMatch,
	getSelectPageIndex,
	Key,
	type KeybindingsManager,
	matchesKey,
	renderFakeCursor,
	sliceByColumn,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const MAX_VISIBLE_SKILLS = 10;
const DESCRIPTION_LINES = 2;

export interface ThemePort {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

/** Enough of a skill for the picker to render and toggle. */
export interface SkillRow {
	name: string;
	description: string;
	filePath: string;
	disableModelInvocation: boolean;
}

export interface FilterState {
	overrides: Record<string, "on" | "off">;
}

export interface SkillFilterActions {
	isHidden(skill: { name: string; disableModelInvocation: boolean }, state: FilterState): boolean;
	isDirty(initial: FilterState, state: FilterState): boolean;
	toggle(initial: FilterState, state: FilterState, skill: SkillRow): FilterState;
	save(state: FilterState): void;
}

/** Green for visible, amber for hidden. Selection does not change these. */
function visibilityColor(hidden: boolean): "success" | "warning" {
	return hidden ? "warning" : "success";
}

export function formatSkillList<T extends { name: string }>(
	skills: readonly T[],
	hidden: (skill: T) => boolean,
	theme: ThemePort,
	statePath: string,
): string {
	const sorted = skills.slice().sort((a, b) => a.name.localeCompare(b.name));
	const lines: string[] = [];
	if (sorted.length === 0) {
		lines.push("No skills found.");
	} else {
		const visible = sorted.filter((skill) => !hidden(skill));
		const hiddenSkills = sorted.filter((skill) => hidden(skill));
		const mark = (isHiddenSkill: boolean) => theme.fg(visibilityColor(isHiddenSkill), isHiddenSkill ? "✗" : "✓");
		if (hiddenSkills.length === 0) {
			lines.push(theme.fg(visibilityColor(false), `All skills visible (${sorted.length}):`));
			for (const skill of sorted) lines.push(`  ${mark(false)} ${skill.name}`);
		} else {
			lines.push(theme.fg(visibilityColor(false), `Visible skills (${visible.length}):`));
			for (const skill of visible) lines.push(`  ${mark(false)} ${skill.name}`);
			lines.push("");
			lines.push(theme.fg(visibilityColor(true), `Hidden skills (${hiddenSkills.length}):`));
			for (const skill of hiddenSkills) lines.push(`  ${mark(true)} ${skill.name}`);
		}
	}
	lines.push("");
	lines.push(`State: ${statePath}`);
	return lines.join("\n");
}

/**
 * Toggle list for `/skill-filter`. Skills stay sorted by name.
 * `/` opens a name filter. Space toggles locally; Enter saves and quits.
 * Escape asks before discarding unsaved changes.
 */
export class SkillFilterComponent implements Component {
	readonly capturesViewportInput = true;
	private readonly skills: readonly SkillRow[];
	private readonly initialState: FilterState;
	private readonly theme: ThemePort;
	private readonly keybindings: KeybindingsManager;
	private readonly done: (changed: boolean) => void;
	private readonly confirmDiscard: () => Promise<boolean>;
	private readonly actions: SkillFilterActions;
	private state: FilterState;
	private filtered: readonly SkillRow[];
	private selectedIndex = 0;
	private searching = false;
	private query = "";
	private error?: string;
	private closed = false;
	private confirming = false;
	private saved = false;
	private mousePressedIndex?: number;
	private listStartLine = 0;
	private visibleStart = 0;
	private visibleEnd = 0;
	private cachedWidth?: number;
	private cachedLines?: readonly string[];
	private _focused = false;

	get focused(): boolean {
		return this._focused;
	}

	set focused(value: boolean) {
		if (this._focused === value) return;
		this._focused = value;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	constructor(
		skills: readonly SkillRow[],
		state: FilterState,
		theme: ThemePort,
		keybindings: KeybindingsManager,
		done: (changed: boolean) => void,
		confirmDiscard: () => Promise<boolean>,
		actions: SkillFilterActions,
	) {
		this.skills = skills;
		this.state = state;
		this.initialState = { overrides: { ...state.overrides } };
		this.filtered = skills;
		this.theme = theme;
		this.keybindings = keybindings;
		this.done = done;
		this.confirmDiscard = confirmDiscard;
		this.actions = actions;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): readonly string[] {
		if (this.cachedLines && this.cachedWidth === width) return this.cachedLines;
		this.cachedWidth = width;
		this.cachedLines = this.buildLines(width);
		return this.cachedLines;
	}

	handleInput(data: string): void {
		if (this.closed || this.confirming) return;
		if (this.keybindings.matches(data, "tui.select.cancel")) {
			this.cancel();
			return;
		}
		if (this.keybindings.matches(data, "tui.select.up") || (!this.searching && matchesKey(data, "k"))) {
			this.move(-1);
			return;
		}
		if (this.keybindings.matches(data, "tui.select.down") || (!this.searching && matchesKey(data, "j"))) {
			this.move(1);
			return;
		}
		const pageIndex = getSelectPageIndex(
			this.keybindings,
			data,
			this.selectedIndex,
			this.filtered.length,
			MAX_VISIBLE_SKILLS,
		);
		if (pageIndex !== undefined) {
			if (this.filtered.length === 0 || pageIndex === this.selectedIndex) return;
			this.selectedIndex = pageIndex;
			this.invalidate();
			return;
		}

		if (this.keybindings.matches(data, "tui.select.confirm")) {
			this.saveAndQuit();
			return;
		}
		if (matchesKey(data, Key.space)) {
			this.toggleSelected();
			return;
		}

		if (this.searching) {
			if (this.keybindings.matches(data, "tui.editor.deleteCharBackward")) {
				this.deleteQueryChar();
				return;
			}
			const text = nameQueryText(data);
			if (text) {
				this.query += text;
				this.applySearch();
				this.invalidate();
			}
			return;
		}

		if (matchesKey(data, Key.slash)) this.startSearch();
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.closed || this.confirming) return { handled: true, render: false };
		this.render(event.width);
		if (event.type === "wheel" && event.wheelDelta) {
			if (this.filtered.length === 0) return { handled: true, render: false };
			const delta = event.wheelDelta < 0 ? -1 : 1;
			const previous = this.selectedIndex;
			this.selectedIndex = Math.max(0, Math.min(this.filtered.length - 1, this.selectedIndex + delta));
			if (this.selectedIndex !== previous) this.invalidate();
			return { handled: true, render: this.selectedIndex !== previous };
		}
		if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
		const itemIndex = this.visibleStart + event.y - this.listStartLine;
		if (itemIndex < this.visibleStart || itemIndex >= this.visibleEnd) return undefined;
		if (event.type === "press") {
			this.mousePressedIndex = itemIndex;
			this.selectedIndex = itemIndex;
			this.invalidate();
			return { handled: true, focus: true };
		}
		this.selectedIndex = this.mousePressedIndex ?? itemIndex;
		this.mousePressedIndex = undefined;
		this.toggleSelected();
		return { handled: true };
	}

	private buildLines(width: number): string[] {
		const lines: string[] = [];
		const hidden = this.skills.filter((skill) => this.actions.isHidden(skill, this.state)).length;
		const summary = this.skills.length === 0 ? "no skills" : hidden === 0 ? "all visible" : `${hidden} hidden`;
		const status = this.actions.isDirty(this.initialState, this.state) ? `${summary} · unsaved` : summary;
		lines.push(
			truncateToWidth(
				this.theme.fg("accent", this.theme.bold("Skill Filter")) + this.theme.fg("dim", `  ${status}`),
				width,
			),
		);
		if (this.searching) {
			lines.push(this.renderQuery(width));
		} else {
			lines.push(this.renderHint(width));
		}
		lines.push("");
		this.listStartLine = lines.length;

		if (this.skills.length === 0) {
			this.visibleStart = 0;
			this.visibleEnd = 0;
			lines.push(truncateToWidth(this.theme.fg("dim", "  No skills found."), width));
		} else if (this.filtered.length === 0) {
			this.visibleStart = 0;
			this.visibleEnd = 0;
			lines.push(truncateToWidth(this.theme.fg("warning", "  No matching skills"), width));
		} else {
			const maxLabelWidth = Math.min(36, Math.max(...this.skills.map((skill) => visibleWidth(skill.name))));
			const range = visibleRange(this.selectedIndex, this.filtered.length, MAX_VISIBLE_SKILLS);
			this.visibleStart = range.start;
			this.visibleEnd = range.end;
			for (let index = range.start; index < range.end; index++) {
				const skill = this.filtered[index];
				if (!skill) continue;
				lines.push(this.renderSkill(skill, index === this.selectedIndex, width, maxLabelWidth));
			}
			if (range.start > 0 || range.end < this.filtered.length) {
				lines.push(
					truncateToWidth(this.theme.fg("dim", `  (${this.selectedIndex + 1}/${this.filtered.length})`), width),
				);
			}
			const selected = this.filtered[this.selectedIndex];
			const detail = selected ? this.detail(selected) : "";
			lines.push("");
			const detailWidth = Math.max(1, width - 2);
			for (const line of previewLines(detail, detailWidth, DESCRIPTION_LINES)) {
				lines.push(line ? truncateToWidth(this.theme.fg("dim", `  ${line}`), width) : "");
			}
		}

		if (this.error) {
			lines.push("");
			lines.push(truncateToWidth(this.theme.fg("error", `  ${this.error}`), width));
		}
		lines.push("");
		return lines;
	}

	private renderSkill(skill: SkillRow, selected: boolean, width: number, maxLabelWidth: number): string {
		const prefix = selected ? this.theme.fg("accent", "→ ") : "  ";
		const label = truncateToWidth(skill.name, maxLabelWidth, "");
		const labelPadded = label + " ".repeat(Math.max(0, maxLabelWidth - visibleWidth(label)));
		const labelText = selected ? this.theme.fg("accent", labelPadded) : labelPadded;
		const visible = !this.actions.isHidden(skill, this.state);
		const value = visible ? "visible" : "hidden";
		const separator = "  ";
		const valueMax = Math.max(1, width - visibleWidth(prefix) - maxLabelWidth - visibleWidth(separator));
		const valueText = this.theme.fg(visibilityColor(!visible), truncateToWidth(value, valueMax, ""));
		return truncateToWidth(prefix + labelText + separator + valueText, width);
	}

	private detail(skill: SkillRow): string {
		const description = skill.description.trim();
		const duplicate = this.skills.some((item) => item !== skill && item.name === skill.name);
		if (!duplicate) return description;
		return description ? `${description} (${skill.filePath})` : skill.filePath;
	}

	private renderHint(width: number): string {
		const save = joinKeys(this.keybindings.getKeys("tui.select.confirm"), "enter");
		const cancel = joinKeys(this.keybindings.getKeys("tui.select.cancel"), "esc");
		const parts: [string, string][] = [
			["↑↓", "move"],
			["space", "toggle"],
			[save, "save"],
			[cancel, this.actions.isDirty(this.initialState, this.state) ? "discard" : "close"],
			["/", "search"],
		];
		const line = parts
			.map(([key, action]) => `${this.theme.fg("accent", key)} ${this.theme.fg("dim", action)}`)
			.join(this.theme.fg("dim", " · "));
		return truncateToWidth(line, width);
	}

	private renderQuery(width: number): string {
		const cursorWidth = this._focused ? 1 : 0;
		const available = Math.max(0, width - 1 - cursorWidth);
		const queryWidth = visibleWidth(this.query);
		const query = queryWidth <= available ? this.query : sliceByColumn(this.query, queryWidth - available, available);
		const cursor = this._focused ? CURSOR_MARKER + renderFakeCursor(" ") : "";
		const placeholder = this.query.length === 0 ? this.theme.fg("dim", "skill name") : "";
		return truncateToWidth(`/${query}${cursor}${placeholder}`, width);
	}

	private startSearch(): void {
		if (this.searching) return;
		this.searching = true;
		this.query = "";
		this.invalidate();
	}

	private exitSearch(): void {
		if (!this.searching) return;
		const selected = this.filtered[this.selectedIndex];
		this.searching = false;
		this.query = "";
		this.filtered = this.skills;
		if (selected) {
			const index = this.skills.indexOf(selected);
			if (index >= 0) this.selectedIndex = index;
		}
		this.invalidate();
	}

	private deleteQueryChar(): void {
		if (this.query.length === 0) {
			this.exitSearch();
			return;
		}
		this.query = this.query.slice(0, -1);
		this.applySearch();
		this.invalidate();
	}

	private applySearch(): void {
		const selected = this.filtered[this.selectedIndex];
		const query = this.query;
		this.filtered = query ? this.skills.filter((skill) => matchesSkillQuery(skill.name, query)) : this.skills;
		if (this.filtered.length === 0) {
			this.selectedIndex = 0;
			return;
		}
		const kept = selected ? this.filtered.indexOf(selected) : -1;
		this.selectedIndex = kept >= 0 ? kept : 0;
	}

	private move(delta: number): void {
		const count = this.filtered.length;
		if (count === 0) return;
		this.selectedIndex = (this.selectedIndex + delta + count) % count;
		this.invalidate();
	}

	private toggleSelected(): void {
		const skill = this.filtered[this.selectedIndex];
		if (!skill) return;
		this.state = this.actions.toggle(this.initialState, this.state, skill);
		this.error = undefined;
		this.invalidate();
	}

	private saveAndQuit(): void {
		if (this.closed || this.confirming) return;
		if (this.actions.isDirty(this.initialState, this.state)) {
			try {
				this.actions.save(this.state);
			} catch (error) {
				this.error = `Failed to save: ${errorMessage(error)}`;
				this.invalidate();
				return;
			}
			this.saved = true;
		}
		this.finish();
	}

	private cancel(): void {
		if (this.closed || this.confirming) return;
		if (!this.actions.isDirty(this.initialState, this.state)) {
			this.finish();
			return;
		}
		this.confirming = true;
		void this.confirmDiscard()
			.then((discard) => {
				this.confirming = false;
				if (this.closed) return;
				if (discard) this.finish();
			})
			.catch(() => {
				this.confirming = false;
			});
	}

	private finish(): void {
		if (this.closed) return;
		this.closed = true;
		this.done(this.saved);
	}
}

/** Case-insensitive name search. An empty query matches every name. */
function matchesSkillQuery(name: string, query: string): boolean {
	return fuzzyMatch(query, name).matches;
}

const NAME_CHAR = /^[A-Za-z0-9._-]$/;

/** Characters from a key or paste that may be appended to the name filter, or undefined to ignore the input. */
function nameQueryText(data: string): string | undefined {
	const text = decodePrintableKey(data) ?? (isPlainText(data) ? data : undefined);
	if (!text || ![...text].every((ch) => NAME_CHAR.test(ch))) return undefined;
	return text;
}

function isPlainText(data: string): boolean {
	return (
		data.length > 0 &&
		![...data].some((ch) => {
			const code = ch.charCodeAt(0);
			return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
		})
	);
}

function visibleRange(selectedIndex: number, count: number, maxVisible: number): { start: number; end: number } {
	const window = Math.min(maxVisible, count);
	const start = Math.max(0, Math.min(selectedIndex - Math.floor(window / 2), count - window));
	return { start, end: Math.min(start + window, count) };
}

function previewLines(text: string, width: number, maxLines: number): string[] {
	const wrapped = text ? wrapTextWithAnsi(text, width) : [];
	const shown = wrapped.slice(0, maxLines);
	if (wrapped.length > maxLines) {
		const last = shown[maxLines - 1] ?? "";
		shown[maxLines - 1] = `${truncateToWidth(last, Math.max(1, width - 1), "")}…`;
	}
	while (shown.length < maxLines) shown.push("");
	return shown;
}

function joinKeys(keys: readonly string[], fallback: string): string {
	const labels = keys.map(formatKeyLabel).filter(Boolean);
	return labels.length > 0 ? labels.join("/") : fallback;
}

function formatKeyLabel(key: string): string {
	switch (key) {
		case "escape":
		case "esc":
			return "esc";
		case "enter":
		case "return":
			return "enter";
		default:
			return key;
	}
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
