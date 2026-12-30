/**
 * Hide or show skills in Pi's system prompt without editing SKILL.md.
 *
 * `/skill-filter` opens a picker sorted by name. Press / to search by name.
 * Overrides live in `<agent-dir>/skill-filter.json` (usually
 * ~/.pi/agent/skill-filter.json) as `skillOverrides`: one skill name maps to
 * `"on"` or `"off"`, never both. On each run those entries override
 * `disable-model-invocation` for the prompt only. Saving a change reloads Pi
 * so that visibility is active immediately. A name left out keeps the skill's
 * own setting. Explicit /skill:name commands still work.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionCommandContext,
	getAgentDir,
	type KeybindingsManager,
	parseFrontmatter,
	type Skill,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	type Component,
	CURSOR_MARKER,
	decodePrintableKey,
	type EditorComponent,
	fuzzyMatch,
	getSelectPageIndex,
	Key,
	matchesKey,
	renderFakeCursor,
	sliceByColumn,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const COMMAND = "skill-filter";
const STATE_VERSION = 1;
const SUBCOMMANDS = ["list", "enable", "disable"] as const;
const MAX_VISIBLE_SKILLS = 10;
const DESCRIPTION_LINES = 2;

type SkillOverride = "on" | "off";

interface SkillFilterState {
	overrides: Record<string, SkillOverride>;
}

type LoadResult = { state: SkillFilterState } | { error: string };

const SUBCOMMAND_DESCRIPTIONS: Record<(typeof SUBCOMMANDS)[number], string> = {
	list: "Show visible and hidden skills",
	enable: "Show a skill in the system prompt",
	disable: "Hide a skill from the system prompt",
};

export default function (pi: ExtensionAPI) {
	let lastStateError: string | undefined;

	pi.on("session_start", (_event, ctx) => {
		const previousEditor = ctx.ui.getEditorComponent();
		ctx.ui.setEditorComponent((tui, theme, keybindings) => {
			const editor =
				previousEditor?.(tui, theme, keybindings) ??
				new CustomEditor(tui, theme, keybindings, { embedWorkingStatus: true });
			return installSkillTabCycling(editor, keybindings);
		});

		ctx.ui.addAutocompleteProvider((current) => ({
			async getSuggestions(lines, cursorLine, cursorCol, options) {
				const argumentText = skillFilterArgument(lines, cursorLine, cursorCol);
				if (argumentText === undefined) {
					return current.getSuggestions(lines, cursorLine, cursorCol, options);
				}
				// Explicit Tab. A unique skill name is one item; skill-name Tab handling lists it
				// instead of inserting it. Typing does not open a one-item chooser.
				if (options.force) {
					const items = completionItems(argumentText, skillCompletions(pi));
					return items.length > 0 ? { items, prefix: argumentText } : null;
				}
				return current.getSuggestions(lines, cursorLine, cursorCol, options);
			},
			applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
				return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			},
			shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
				return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
			},
		}));
	});

	pi.on("before_agent_start", (event, ctx) => {
		const loaded = loadState();
		if ("error" in loaded) {
			if (lastStateError !== loaded.error) {
				lastStateError = loaded.error;
				ctx.ui.notify(`${loaded.error} Skill filter was not applied.`, "error");
			}
			return;
		}
		lastStateError = undefined;
		applyFilter(event.systemPromptOptions.skills, loaded.state);
	});

	pi.registerCommand(COMMAND, {
		description: "Toggle, list, enable, or disable skills in the system prompt",
		getArgumentCompletions(prefix: string) {
			const items = completionItems(prefix, skillCompletions(pi));
			// Several matches open a chooser while typing. One match stays hidden until Tab.
			return items.length > 1 ? items : null;
		},
		handler: async (args, ctx) => {
			await handleCommand(args, ctx);
		},
	});
}

async function handleCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const subcommand = tokens[0]?.toLowerCase() ?? "";
	const name = tokens[1];
	const extra = tokens.slice(2);

	if (!subcommand) {
		if (ctx.mode !== "tui") {
			ctx.ui.notify(usage(), "info");
			return;
		}
		await showSkillFilter(ctx);
		return;
	}

	if (subcommand === "list") {
		if (name) {
			ctx.ui.notify("Usage: /skill-filter list", "warning");
			return;
		}
		showList(ctx);
		return;
	}

	if (subcommand === "enable" || subcommand === "disable") {
		if (!name || extra.length > 0) {
			ctx.ui.notify(`Usage: /skill-filter ${subcommand} <skill-name>`, "warning");
			return;
		}
		await setSkill(ctx, name, subcommand === "enable");
		return;
	}

	ctx.ui.notify(`Unknown subcommand: "${tokens[0]}".\n${usage()}`, "warning");
}

function showList(ctx: ExtensionCommandContext): void {
	const loaded = loadState();
	if ("error" in loaded) {
		ctx.ui.notify(loaded.error, "error");
		return;
	}

	const skills = loadedSkills(ctx)
		.slice()
		.sort((a, b) => a.name.localeCompare(b.name));
	const lines: string[] = [];
	if (skills.length === 0) {
		lines.push("No skills found.");
	} else {
		const theme = ctx.ui.theme;
		const visible = skills.filter((skill) => !isHidden(skill, loaded.state));
		const hidden = skills.filter((skill) => isHidden(skill, loaded.state));
		const mark = (isHiddenSkill: boolean) => theme.fg(visibilityColor(isHiddenSkill), isHiddenSkill ? "✗" : "✓");
		if (hidden.length === 0) {
			lines.push(theme.fg(visibilityColor(false), `All skills visible (${skills.length}):`));
			for (const skill of skills) lines.push(`  ${mark(false)} ${skill.name}`);
		} else {
			lines.push(theme.fg(visibilityColor(false), `Visible skills (${visible.length}):`));
			for (const skill of visible) lines.push(`  ${mark(false)} ${skill.name}`);
			lines.push("");
			lines.push(theme.fg(visibilityColor(true), `Hidden skills (${hidden.length}):`));
			for (const skill of hidden) lines.push(`  ${mark(true)} ${skill.name}`);
		}
	}
	lines.push("");
	lines.push(`State: ${statePath()}`);
	ctx.ui.notify(lines.join("\n"), "info");
}

async function setSkill(ctx: ExtensionCommandContext, query: string, enable: boolean): Promise<void> {
	const loaded = loadState();
	if ("error" in loaded) {
		ctx.ui.notify(loaded.error, "error");
		return;
	}

	const resolved = resolveSkill(loadedSkills(ctx), query);
	if ("error" in resolved) {
		ctx.ui.notify(resolved.error, "warning");
		return;
	}

	const skill = resolved.skill;
	const hidden = isHidden(skill, loaded.state);
	if (enable && !hidden) {
		ctx.ui.notify(`Skill "${skill.name}" is already visible.`, "info");
		return;
	}
	if (!enable && hidden) {
		ctx.ui.notify(`Skill "${skill.name}" is already hidden.`, "info");
		return;
	}

	const next = withVisibility(loaded.state, skill.name, enable);

	try {
		saveState(next);
	} catch (error) {
		ctx.ui.notify(`Failed to save skill filter state: ${errorMessage(error)}`, "error");
		return;
	}

	await reloadAfterChange(
		ctx,
		enable ? `Enabled: "${skill.name}" — reloading.` : `Disabled: "${skill.name}" — reloading.`,
	);
}

function usage(): string {
	return [
		"Usage:",
		"  /skill-filter",
		"  /skill-filter list",
		"  /skill-filter enable <skill-name>",
		"  /skill-filter disable <skill-name>",
	].join("\n");
}

async function showSkillFilter(ctx: ExtensionCommandContext): Promise<void> {
	const loaded = loadState();
	if ("error" in loaded) {
		ctx.ui.notify(loaded.error, "error");
		return;
	}

	const skills = loadedSkills(ctx)
		.slice()
		.sort((a, b) => a.name.localeCompare(b.name) || a.filePath.localeCompare(b.filePath));
	const changed = await ctx.ui.custom<boolean>(
		(_tui, theme, keybindings, done) =>
			new SkillFilterComponent(skills, loaded.state, theme, keybindings, done, () =>
				ctx.ui.confirm("Discard changes?", "Unsaved skill visibility changes will be lost."),
			),
		{ blocked: { kind: "question", message: "Skill filter" } },
	);
	if (changed) {
		await reloadAfterChange(ctx, "Skill filter updated — reloading.");
	}
}

function withVisibility(state: SkillFilterState, name: string, enable: boolean): SkillFilterState {
	return { overrides: { ...state.overrides, [name]: enable ? "on" : "off" } };
}

/** Restore the override this name had when editing started, so an undone toggle adds nothing. */
function withInitialMembership(state: SkillFilterState, initial: SkillFilterState, name: string): SkillFilterState {
	const overrides = { ...state.overrides };
	const initialOverride = initial.overrides[name];
	if (initialOverride) overrides[name] = initialOverride;
	else delete overrides[name];
	return { overrides };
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

function loadedSkills(ctx: ExtensionCommandContext): Skill[] {
	return ctx.getSystemPromptOptions().skills ?? [];
}

function isHidden(skill: { name: string; disableModelInvocation: boolean }, state: SkillFilterState): boolean {
	const override = state.overrides[skill.name];
	if (override === "off") return true;
	if (override === "on") return false;
	return skill.disableModelInvocation;
}

/** Green for visible, amber for hidden. Selection does not change these. */
function visibilityColor(hidden: boolean): "success" | "warning" {
	return hidden ? "warning" : "success";
}

function applyFilter(skills: Skill[], state: SkillFilterState): void {
	for (const skill of skills) {
		const override = state.overrides[skill.name];
		if (override === "off") skill.disableModelInvocation = true;
		else if (override === "on") skill.disableModelInvocation = false;
	}
}

function resolveSkill(skills: readonly Skill[], query: string): { skill: Skill } | { error: string } {
	const exact = skills.filter((skill) => skill.name === query);
	if (exact.length === 1 && exact[0]) return { skill: exact[0] };
	if (exact.length > 1) return ambiguous(query, exact);

	const folded = query.toLowerCase();
	const insensitive = skills.filter((skill) => skill.name.toLowerCase() === folded);
	if (insensitive.length === 1 && insensitive[0]) return { skill: insensitive[0] };
	if (insensitive.length > 1) return ambiguous(query, insensitive);

	const prefix = skills.filter((skill) => skill.name.startsWith(query) || skill.name.toLowerCase().startsWith(folded));
	if (prefix.length === 1 && prefix[0]) return { skill: prefix[0] };
	if (prefix.length > 1) return ambiguous(query, prefix);

	return { error: `Skill not found: "${query}". Use /skill-filter list to see available skills.` };
}

function ambiguous(query: string, matches: readonly Skill[]): { error: string } {
	const names = [...new Set(matches.map((skill) => skill.name))].sort().join(", ");
	return { error: `Skill name "${query}" matches multiple skills: ${names}. Use the full name.` };
}

function statePath(): string {
	return join(getAgentDir(), "skill-filter.json");
}

function loadState(): LoadResult {
	const path = statePath();
	if (!existsSync(path)) return { state: emptyState() };

	let raw: string;
	try {
		raw = readFileSync(path, "utf-8");
	} catch (error) {
		return { error: `Could not read ${path}: ${errorMessage(error)}` };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { error: `Skill filter state is not valid JSON: ${path}` };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { error: `Skill filter state must be a JSON object: ${path}` };
	}

	const record = parsed as Record<string, unknown>;
	if (record.version !== undefined && record.version !== STATE_VERSION) {
		return { error: `Unsupported skill filter state version in ${path}` };
	}
	return parseOverrides(record.skillOverrides, path);
}

function parseOverrides(value: unknown, path: string): LoadResult {
	if (value === undefined) return { state: emptyState() };
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { error: `skillOverrides must be an object of skill name to "on" or "off": ${path}` };
	}

	const overrides: Record<string, SkillOverride> = {};
	for (const [key, item] of Object.entries(value)) {
		const name = key.trim();
		if (!name) return { error: `skillOverrides has an empty skill name in ${path}` };
		if (overrides[name]) return { error: `skillOverrides names "${name}" more than once in ${path}` };
		if (item !== "on" && item !== "off") {
			return { error: `skillOverrides["${name}"] must be "on" or "off" in ${path}` };
		}
		overrides[name] = item;
	}
	return { state: { overrides: sortedOverrides(overrides) } };
}

function emptyState(): SkillFilterState {
	return { overrides: {} };
}

function saveState(state: SkillFilterState): void {
	const path = statePath();
	mkdirSync(dirname(path), { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	const payload = {
		version: STATE_VERSION,
		skillOverrides: sortedOverrides(state.overrides),
	};
	writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
	renameSync(tmp, path);
}

function sortedOverrides(overrides: Record<string, SkillOverride>): Record<string, SkillOverride> {
	const sorted: Record<string, SkillOverride> = {};
	for (const name of Object.keys(overrides).sort((a, b) => a.localeCompare(b))) {
		const value = overrides[name];
		if (value) sorted[name] = value;
	}
	return sorted;
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Reload after a saved visibility change. The override still applies on the next turn if reload cannot run. */
async function reloadAfterChange(ctx: ExtensionCommandContext, summary: string): Promise<void> {
	ctx.ui.notify(summary, "info");
	try {
		await ctx.reload();
	} catch (error) {
		// A reload that fails after shutdown leaves this ctx stale; don't notify with it.
		try {
			ctx.ui.notify(`Saved, but Pi did not reload: ${errorMessage(error)}. It applies on the next turn.`, "warning");
		} catch {
			// The failed reload already reported the error, or this ctx can no longer notify.
		}
	}
}

interface SkillCompletion {
	name: string;
	description?: string;
	hidden: boolean;
}

function skillCompletions(pi: ExtensionAPI): SkillCompletion[] {
	const loaded = loadState();
	const state = "state" in loaded ? loaded.state : emptyState();
	try {
		return pi
			.getCommands()
			.filter((command) => command.source === "skill" && command.name.startsWith("skill:"))
			.map((command) => {
				const name = command.name.slice("skill:".length);
				return {
					name,
					description: command.description,
					hidden: isHidden(
						{ name, disableModelInvocation: disablesModelInvocation(command.sourceInfo.path) },
						state,
					),
				};
			})
			.sort((a, b) => a.name.localeCompare(b.name));
	} catch {
		return [];
	}
}

const invocationFlagCache = new Map<string, { mtimeMs: number; size: number; hidden: boolean }>();

/** The skill file's own `disable-model-invocation`, ignoring filter overrides. */
function disablesModelInvocation(filePath: string): boolean {
	let stamp: { mtimeMs: number; size: number };
	try {
		const file = statSync(filePath);
		stamp = { mtimeMs: file.mtimeMs, size: file.size };
	} catch {
		return false;
	}
	const cached = invocationFlagCache.get(filePath);
	if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) return cached.hidden;
	let hidden = false;
	try {
		const { frontmatter } = parseFrontmatter(readFileSync(filePath, "utf-8"));
		hidden = frontmatter["disable-model-invocation"] === true;
	} catch {
		hidden = false;
	}
	invocationFlagCache.set(filePath, { ...stamp, hidden });
	return hidden;
}

/** Argument text of `/skill-filter ...` before the cursor, or undefined when that command is not being typed. */
function skillFilterArgument(lines: string[], cursorLine: number, cursorCol: number): string | undefined {
	if (cursorLine !== 0) return undefined;
	const commandText = (lines[0] ?? "").slice(0, cursorCol).trimStart();
	const spaceIndex = commandText.indexOf(" ");
	if (spaceIndex === -1 || commandText.slice(1, spaceIndex) !== COMMAND) return undefined;
	return commandText.slice(spaceIndex + 1);
}

function completionItems(argumentText: string, skills: readonly SkillCompletion[]): AutocompleteItem[] {
	const trailingSpace = /\s$/.test(argumentText);
	const tokens = argumentText.trim().split(/\s+/).filter(Boolean);

	if (tokens.length === 0 || (tokens.length === 1 && !trailingSpace)) {
		const query = (tokens[0] ?? "").toLowerCase();
		return SUBCOMMANDS.filter((subcommand) => subcommand.startsWith(query)).map((subcommand) => ({
			value: `${subcommand} `,
			label: subcommand,
			description: SUBCOMMAND_DESCRIPTIONS[subcommand],
		}));
	}

	if (!isSkillNameArgument(argumentText)) return [];
	const subcommand = tokens[0]?.toLowerCase() === "disable" ? "disable" : "enable";
	const query = (tokens[1] ?? "").toLowerCase();
	// enable can only show a hidden skill; disable can only hide a visible one.
	return skills
		.filter(
			(skill) =>
				skill.name.toLowerCase().startsWith(query) && (subcommand === "enable" ? skill.hidden : !skill.hidden),
		)
		.map((skill) => ({
			value: `${subcommand} ${skill.name} `,
			label: skill.name,
			description: skill.description,
		}));
}

/** True while the cursor is completing a skill name for enable or disable, not the subcommand itself. */
function isSkillNameArgument(argumentText: string): boolean {
	const trailingSpace = /\s$/.test(argumentText);
	const tokens = argumentText.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0 || tokens.length > 2 || (tokens.length === 2 && trailingSpace)) return false;
	if (tokens.length === 1 && !trailingSpace) return false;
	const subcommand = tokens[0]?.toLowerCase();
	return subcommand === "enable" || subcommand === "disable";
}

function isSkillCompletionItem(item: AutocompleteItem, argumentText: string): boolean {
	const subcommand = argumentText.trim().split(/\s+/)[0]?.toLowerCase();
	return (
		(subcommand === "enable" || subcommand === "disable") &&
		item.label.length > 0 &&
		item.value === `${subcommand} ${item.label} `
	);
}

const cyclingEditors = new WeakSet<object>();

interface SkillCompletionList {
	filteredItems?: readonly AutocompleteItem[];
	selectedIndex?: number;
	setSelectedIndex?(index: number): void;
}

interface SkillCompletionEditor extends EditorComponent {
	isShowingAutocomplete?(): boolean;
	getLines?(): string[];
	getCursor?(): { line: number; col: number };
	insertCompletion?(item: AutocompleteItem, prefix: string): void;
	applyAutocompleteSuggestions?(suggestions: { items: AutocompleteItem[]; prefix: string }, state: string): void;
	autocompleteList?: SkillCompletionList;
	autocompleteState?: string | null;
}

/**
 * The built-in chooser inserts a unique Tab match and accepts the highlighted row on the next Tab.
 * For enable/disable skill names, the first Tab only lists matches. Another Tab accepts a skill when
 * it is the only row; otherwise it moves to the next row and wraps.
 */
function installSkillTabCycling(editor: EditorComponent, keybindings: KeybindingsManager): EditorComponent {
	if (cyclingEditors.has(editor)) return editor;
	const target = editor as SkillCompletionEditor;
	const canCycle = typeof target.handleInput === "function" && typeof target.isShowingAutocomplete === "function";
	const canListUnique =
		typeof target.insertCompletion === "function" && typeof target.applyAutocompleteSuggestions === "function";
	if (!canCycle && !canListUnique) return editor;
	cyclingEditors.add(editor);

	if (canCycle) {
		const originalHandleInput = target.handleInput.bind(target);
		target.handleInput = (data: string) => {
			if (keybindings.matches(data, "tui.input.tab") && cycleOpenSkillList(target)) return;
			originalHandleInput(data);
		};
	}
	if (canListUnique && target.insertCompletion) {
		const originalInsert = target.insertCompletion.bind(target);
		target.insertCompletion = (item, prefix) => {
			if (!target.autocompleteState && isSkillNameCompletion(target, item, prefix)) {
				target.applyAutocompleteSuggestions?.({ items: [item], prefix }, "force");
				return;
			}
			originalInsert(item, prefix);
		};
	}
	return editor;
}

function skillNameArgument(editor: SkillCompletionEditor): string | undefined {
	if (!editor.getLines || !editor.getCursor) return undefined;
	const cursor = editor.getCursor();
	const argument = skillFilterArgument(editor.getLines(), cursor.line, cursor.col);
	if (argument === undefined || !isSkillNameArgument(argument)) return undefined;
	return argument;
}

function isSkillNameCompletion(editor: SkillCompletionEditor, item: AutocompleteItem, prefix: string): boolean {
	const argument = skillNameArgument(editor);
	return argument !== undefined && argument === prefix && isSkillCompletionItem(item, argument);
}

/** Move the open skill list to the next row. A single row is left for Tab to accept. */
function cycleOpenSkillList(editor: SkillCompletionEditor): boolean {
	if (!editor.isShowingAutocomplete?.()) return false;
	const argument = skillNameArgument(editor);
	const list = editor.autocompleteList;
	const items = list?.filteredItems;
	if (!argument || !items || items.length <= 1 || !list.setSelectedIndex) return false;
	if (!items.every((item) => isSkillCompletionItem(item, argument))) return false;
	const count = items.length;
	const selected = list.selectedIndex;
	const current = selected === undefined || selected < 0 || selected >= count ? 0 : selected;
	list.setSelectedIndex((current + 1) % count);
	editor.invalidate();
	return true;
}

/**
 * Toggle list for `/skill-filter`. Skills stay sorted by name.
 * `/` opens a name filter. Space toggles locally; Enter saves and quits.
 * Escape asks before discarding unsaved changes.
 */
class SkillFilterComponent implements Component {
	readonly capturesViewportInput = true;
	private readonly skills: readonly Skill[];
	private readonly initialState: SkillFilterState;
	private readonly theme: Theme;
	private readonly keybindings: KeybindingsManager;
	private readonly done: (changed: boolean) => void;
	private readonly confirmDiscard: () => Promise<boolean>;
	private state: SkillFilterState;
	private filtered: readonly Skill[];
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
		skills: readonly Skill[],
		state: SkillFilterState,
		theme: Theme,
		keybindings: KeybindingsManager,
		done: (changed: boolean) => void,
		confirmDiscard: () => Promise<boolean>,
	) {
		this.skills = skills;
		this.state = state;
		this.initialState = { overrides: { ...state.overrides } };
		this.filtered = skills;
		this.theme = theme;
		this.keybindings = keybindings;
		this.done = done;
		this.confirmDiscard = confirmDiscard;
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
		const hidden = this.skills.filter((skill) => isHidden(skill, this.state)).length;
		const summary = this.skills.length === 0 ? "no skills" : hidden === 0 ? "all visible" : `${hidden} hidden`;
		const status = this.isDirty() ? `${summary} · unsaved` : summary;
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

	private renderSkill(skill: Skill, selected: boolean, width: number, maxLabelWidth: number): string {
		const prefix = selected ? this.theme.fg("accent", "→ ") : "  ";
		const label = truncateToWidth(skill.name, maxLabelWidth, "");
		const labelPadded = label + " ".repeat(Math.max(0, maxLabelWidth - visibleWidth(label)));
		const labelText = selected ? this.theme.fg("accent", labelPadded) : labelPadded;
		const visible = !isHidden(skill, this.state);
		const value = visible ? "visible" : "hidden";
		const separator = "  ";
		const valueMax = Math.max(1, width - visibleWidth(prefix) - maxLabelWidth - visibleWidth(separator));
		const valueText = this.theme.fg(visibilityColor(!visible), truncateToWidth(value, valueMax, ""));
		return truncateToWidth(prefix + labelText + separator + valueText, width);
	}

	private detail(skill: Skill): string {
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
			[cancel, this.isDirty() ? "discard" : "close"],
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
		const next = withVisibility(this.state, skill.name, isHidden(skill, this.state));
		this.state = this.sameVisibility(skill.name, next)
			? withInitialMembership(next, this.initialState, skill.name)
			: next;
		this.error = undefined;
		this.invalidate();
	}

	/** True when every loaded skill with this name has the visibility it had when the picker opened. */
	private sameVisibility(name: string, state: SkillFilterState): boolean {
		return this.skills
			.filter((skill) => skill.name === name)
			.every((skill) => isHidden(skill, state) === isHidden(skill, this.initialState));
	}

	private saveAndQuit(): void {
		if (this.closed || this.confirming) return;
		if (this.isDirty()) {
			try {
				saveState(this.state);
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
		if (!this.isDirty()) {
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

	private isDirty(): boolean {
		return this.skills.some((skill) => isHidden(skill, this.state) !== isHidden(skill, this.initialState));
	}

	private finish(): void {
		if (this.closed) return;
		this.closed = true;
		this.done(this.saved);
	}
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
