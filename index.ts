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
 *
 * This file is the Pi adapter. Visibility rules live in model.ts. The picker
 * and list text live in ui.ts. Neither of those imports this package.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionCommandContext,
	getAgentDir,
	type KeybindingsManager,
	parseFrontmatter,
	type Skill,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem, EditorComponent } from "@earendil-works/pi-tui";
import {
	applyFilter,
	COMMAND,
	completionEntries,
	completionValue,
	createFileStore,
	emptyState,
	errorMessage,
	isDirty,
	isHidden,
	isSkillCompletionValue,
	isSkillNameArgument,
	resolveSkill,
	type SkillCompletion,
	type SkillSnapshot,
	type StateStore,
	skillFilterArgument,
	toggleSkill,
	withVisibility,
} from "./model.ts";
import { formatSkillList, SkillFilterComponent } from "./ui.ts";

const STATE_FILE = "skill-filter.json";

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
		const loaded = store().load();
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

function statePath(): string {
	return join(getAgentDir(), STATE_FILE);
}

function store(): StateStore {
	return createFileStore(statePath());
}

function skillSnapshots(ctx: ExtensionCommandContext): SkillSnapshot[] {
	return (ctx.getSystemPromptOptions().skills ?? []).map(snapshot);
}

function snapshot(skill: Skill): SkillSnapshot {
	return {
		name: skill.name,
		description: skill.description,
		filePath: skill.filePath,
		disableModelInvocation: skill.disableModelInvocation,
	};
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
	const loaded = store().load();
	if ("error" in loaded) {
		ctx.ui.notify(loaded.error, "error");
		return;
	}

	const state = loaded.state;
	ctx.ui.notify(
		formatSkillList(skillSnapshots(ctx), (skill) => isHidden(skill, state), ctx.ui.theme, statePath()),
		"info",
	);
}

async function setSkill(ctx: ExtensionCommandContext, query: string, enable: boolean): Promise<void> {
	const file = store();
	const loaded = file.load();
	if ("error" in loaded) {
		ctx.ui.notify(loaded.error, "error");
		return;
	}

	const resolved = resolveSkill(skillSnapshots(ctx), query);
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
		file.save(next);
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
	const loaded = store().load();
	if ("error" in loaded) {
		ctx.ui.notify(loaded.error, "error");
		return;
	}

	const skills = skillSnapshots(ctx)
		.slice()
		.sort((a, b) => a.name.localeCompare(b.name) || a.filePath.localeCompare(b.filePath));
	const initial = loaded.state;
	const changed = await ctx.ui.custom<boolean>(
		(_tui, theme, keybindings, done) =>
			new SkillFilterComponent(
				skills,
				initial,
				theme,
				keybindings,
				done,
				() => ctx.ui.confirm("Discard changes?", "Unsaved skill visibility changes will be lost."),
				{
					isHidden,
					isDirty: (start, state) => isDirty(skills, start, state),
					toggle: (start, state, skill) => toggleSkill(skills, start, state, skill),
					save: (state) => store().save(state),
				},
			),
		{ blocked: { kind: "question", message: "Skill filter" } },
	);
	if (changed) {
		await reloadAfterChange(ctx, "Skill filter updated — reloading.");
	}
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

function skillCompletions(pi: ExtensionAPI): SkillCompletion[] {
	const loaded = store().load();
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

function completionItems(argumentText: string, skills: readonly SkillCompletion[]): AutocompleteItem[] {
	return completionEntries(argumentText, skills).map((entry) => ({
		value: completionValue(entry),
		label: entry.name,
		description: entry.description,
	}));
}

function isSkillCompletionItem(item: AutocompleteItem, argumentText: string): boolean {
	return isSkillCompletionValue(argumentText, item.label, item.value);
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
