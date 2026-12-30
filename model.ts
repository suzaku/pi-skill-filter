/**
 * Skill visibility rules and skill-filter.json persistence.
 * Import only node:fs and node:path. Callers pass a file path and skill snapshots.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const COMMAND = "skill-filter";
export const STATE_VERSION = 1;
export const SUBCOMMANDS = ["list", "enable", "disable"] as const;

export type Subcommand = (typeof SUBCOMMANDS)[number];
export type SkillOverride = "on" | "off";

export const SUBCOMMAND_DESCRIPTIONS: Record<Subcommand, string> = {
	list: "Show visible and hidden skills",
	enable: "Show a skill in the system prompt",
	disable: "Hide a skill from the system prompt",
};

export interface SkillFilterState {
	overrides: Record<string, SkillOverride>;
}

/** A skill as the filter sees it. Not Pi's Skill type. */
export interface SkillSnapshot {
	name: string;
	description: string;
	filePath: string;
	disableModelInvocation: boolean;
}

export type LoadResult = { state: SkillFilterState } | { error: string };

export interface StateStore {
	load(): LoadResult;
	save(state: SkillFilterState): void;
}

export interface SkillCompletion {
	name: string;
	description?: string;
	hidden: boolean;
}

export type CompletionEntry =
	| { kind: "subcommand"; name: Subcommand; description: string }
	| { kind: "skill"; subcommand: "enable" | "disable"; name: string; description?: string };

export function emptyState(): SkillFilterState {
	return { overrides: {} };
}

/** Read and write one skill-filter.json. The path is the caller's; this does not know the agent dir. */
export function createFileStore(path: string): StateStore {
	return {
		load: () => loadState(path),
		save: (state) => saveState(path, state),
	};
}

export function isHidden(skill: { name: string; disableModelInvocation: boolean }, state: SkillFilterState): boolean {
	const override = state.overrides[skill.name];
	if (override === "off") return true;
	if (override === "on") return false;
	return skill.disableModelInvocation;
}

export function applyFilter(
	skills: readonly { name: string; disableModelInvocation: boolean }[],
	state: SkillFilterState,
): void {
	for (const skill of skills) {
		const override = state.overrides[skill.name];
		if (override === "off") skill.disableModelInvocation = true;
		else if (override === "on") skill.disableModelInvocation = false;
	}
}

export function withVisibility(state: SkillFilterState, name: string, enable: boolean): SkillFilterState {
	return { overrides: { ...state.overrides, [name]: enable ? "on" : "off" } };
}

/** Restore the override this name had when editing started, so an undone toggle adds nothing. */
export function withInitialMembership(
	state: SkillFilterState,
	initial: SkillFilterState,
	name: string,
): SkillFilterState {
	const overrides = { ...state.overrides };
	const initialOverride = initial.overrides[name];
	if (initialOverride) overrides[name] = initialOverride;
	else delete overrides[name];
	return { overrides };
}

/** True when every skill with this name has the visibility it had in `initial`. */
export function sameVisibility(
	skills: readonly { name: string; disableModelInvocation: boolean }[],
	name: string,
	state: SkillFilterState,
	initial: SkillFilterState,
): boolean {
	return skills
		.filter((skill) => skill.name === name)
		.every((skill) => isHidden(skill, state) === isHidden(skill, initial));
}

export function isDirty(
	skills: readonly { name: string; disableModelInvocation: boolean }[],
	initial: SkillFilterState,
	state: SkillFilterState,
): boolean {
	return skills.some((skill) => isHidden(skill, state) !== isHidden(skill, initial));
}

/**
 * Flip one skill. If that returns every same-named skill to its starting visibility,
 * drop the override that the flip just added.
 */
export function toggleSkill(
	skills: readonly { name: string; disableModelInvocation: boolean }[],
	initial: SkillFilterState,
	state: SkillFilterState,
	skill: { name: string; disableModelInvocation: boolean },
): SkillFilterState {
	const next = withVisibility(state, skill.name, isHidden(skill, state));
	return sameVisibility(skills, skill.name, next, initial) ? withInitialMembership(next, initial, skill.name) : next;
}

export function resolveSkill<T extends { name: string }>(
	skills: readonly T[],
	query: string,
): { skill: T } | { error: string } {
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

/** Argument text of `/skill-filter ...` before the cursor, or undefined when that command is not being typed. */
export function skillFilterArgument(lines: string[], cursorLine: number, cursorCol: number): string | undefined {
	if (cursorLine !== 0) return undefined;
	const commandText = (lines[0] ?? "").slice(0, cursorCol).trimStart();
	const spaceIndex = commandText.indexOf(" ");
	if (spaceIndex === -1 || commandText.slice(1, spaceIndex) !== COMMAND) return undefined;
	return commandText.slice(spaceIndex + 1);
}

/** True while the cursor is completing a skill name for enable or disable, not the subcommand itself. */
export function isSkillNameArgument(argumentText: string): boolean {
	const trailingSpace = /\s$/.test(argumentText);
	const tokens = argumentText.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0 || tokens.length > 2 || (tokens.length === 2 && trailingSpace)) return false;
	if (tokens.length === 1 && !trailingSpace) return false;
	const subcommand = tokens[0]?.toLowerCase();
	return subcommand === "enable" || subcommand === "disable";
}

export function completionEntries(argumentText: string, skills: readonly SkillCompletion[]): CompletionEntry[] {
	const trailingSpace = /\s$/.test(argumentText);
	const tokens = argumentText.trim().split(/\s+/).filter(Boolean);

	if (tokens.length === 0 || (tokens.length === 1 && !trailingSpace)) {
		const query = (tokens[0] ?? "").toLowerCase();
		return SUBCOMMANDS.filter((subcommand) => subcommand.startsWith(query)).map((subcommand) => ({
			kind: "subcommand",
			name: subcommand,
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
			kind: "skill",
			subcommand,
			name: skill.name,
			description: skill.description,
		}));
}

/** Value inserted for a completion. The trailing space is part of the tab-cycling match. */
export function completionValue(entry: CompletionEntry): string {
	return entry.kind === "subcommand" ? `${entry.name} ` : `${entry.subcommand} ${entry.name} `;
}

export function isSkillCompletionValue(argumentText: string, label: string, value: string): boolean {
	const subcommand = argumentText.trim().split(/\s+/)[0]?.toLowerCase();
	return (
		(subcommand === "enable" || subcommand === "disable") && label.length > 0 && value === `${subcommand} ${label} `
	);
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function ambiguous(query: string, matches: readonly { name: string }[]): { error: string } {
	const names = [...new Set(matches.map((skill) => skill.name))].sort().join(", ");
	return { error: `Skill name "${query}" matches multiple skills: ${names}. Use the full name.` };
}

function loadState(path: string): LoadResult {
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

function saveState(path: string, state: SkillFilterState): void {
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
