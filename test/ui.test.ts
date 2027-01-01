import assert from "node:assert/strict";
import { test } from "node:test";
import type { KeybindingsManager } from "@earendil-works/pi-tui";
import { isDirty, isHidden, type SkillFilterState, toggleSkill } from "../src/model.ts";
import { formatSkillList, SkillFilterComponent, type SkillRow, type ThemePort } from "../src/ui.ts";

const theme: ThemePort = {
	fg: (color, text) => `<${color}>${text}</${color}>`,
	bold: (text) => `*${text}*`,
};

const plain: ThemePort = {
	fg: (_color, text) => text,
	bold: (text) => text,
};

function keys(): KeybindingsManager {
	const bindings: Record<string, string[]> = {
		"tui.select.cancel": ["esc"],
		"tui.select.up": ["up"],
		"tui.select.down": ["down"],
		"tui.select.pageDown": ["pageDown"],
		"tui.select.confirm": ["enter"],
		"tui.editor.deleteCharBackward": ["backspace"],
	};
	return {
		matches: (data: string, id: string) => bindings[id]?.includes(data) ?? false,
		getKeys: (id: string) => bindings[id] ?? [],
	} as KeybindingsManager;
}

function row(name: string, hidden = false, filePath = `${name}.md`, description = `${name} description`): SkillRow {
	return { name, description, filePath, disableModelInvocation: hidden };
}

function open(skills: readonly SkillRow[], state: SkillFilterState = { overrides: {} }) {
	const saved: SkillFilterState[] = [];
	let result: boolean | undefined;
	let discards = 0;
	let discard = true;
	const component = new SkillFilterComponent(
		skills,
		state,
		plain,
		keys(),
		(changed) => {
			result = changed;
		},
		async () => {
			discards += 1;
			return discard;
		},
		{
			isHidden,
			isDirty: (initial, current) => isDirty(skills, initial, current),
			toggle: (initial, current, skill) => toggleSkill(skills, initial, current, skill),
			save: (next) => {
				saved.push(next);
			},
		},
	);
	return {
		component,
		saved,
		get result() {
			return result;
		},
		get discards() {
			return discards;
		},
		declineDiscard() {
			discard = false;
		},
		text: () => component.render(80).join("\n"),
	};
}

async function flush(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

test("list text sorts by name and groups hidden skills", () => {
	const skills = [row("zeta"), row("alpha", true), row("beta")];
	const text = formatSkillList(skills, (skill) => skill.disableModelInvocation, theme, "/tmp/skill-filter.json");
	assert.equal(
		text,
		[
			"<success>Visible skills (2):</success>",
			"  <success>✓</success> beta",
			"  <success>✓</success> zeta",
			"",
			"<warning>Hidden skills (1):</warning>",
			"  <warning>✗</warning> alpha",
			"",
			"State: /tmp/skill-filter.json",
		].join("\n"),
	);
	assert.deepEqual(
		skills.map((skill) => skill.name),
		["zeta", "alpha", "beta"],
	);
});

test("list text has a single section when every skill is visible, and a message when there are none", () => {
	assert.match(
		formatSkillList([row("alpha")], () => false, theme, "/state"),
		/All skills visible \(1\):/,
	);
	assert.match(
		formatSkillList([row("alpha")], () => true, theme, "/state"),
		/Visible skills \(0\):/,
	);
	assert.equal(
		formatSkillList([], () => false, theme, "/state"),
		"No skills found.\n\nState: /state",
	);
});

test("space toggles the selected skill and enter saves that override", () => {
	const picker = open([row("alpha"), row("beta")]);
	picker.component.handleInput(" ");
	assert.match(picker.text(), /unsaved/);
	assert.match(picker.text(), /alpha\s+hidden/);
	picker.component.handleInput("enter");
	assert.equal(picker.result, true);
	assert.deepEqual(picker.saved, [{ overrides: { alpha: "off" } }]);
});

test("toggling back to the original visibility saves nothing", () => {
	const picker = open([row("alpha")]);
	picker.component.handleInput(" ");
	picker.component.handleInput(" ");
	picker.component.handleInput("enter");
	assert.equal(picker.result, false);
	assert.deepEqual(picker.saved, []);
});

test("j moves the selection before space toggles", () => {
	const picker = open([row("alpha"), row("beta")]);
	picker.component.handleInput("j");
	picker.component.handleInput(" ");
	picker.component.handleInput("enter");
	assert.deepEqual(picker.saved, [{ overrides: { beta: "off" } }]);
});

test("escape asks before discarding, and a declined confirm leaves the picker open", async () => {
	const picker = open([row("alpha")]);
	picker.component.handleInput(" ");
	picker.declineDiscard();
	picker.component.handleInput("esc");
	await flush();
	assert.equal(picker.discards, 1);
	assert.equal(picker.result, undefined);
	picker.component.handleInput("enter");
	assert.equal(picker.result, true);
});

test("escape discards unsaved changes when confirmed, and closes immediately when clean", async () => {
	const dirty = open([row("alpha")]);
	dirty.component.handleInput(" ");
	dirty.component.handleInput("esc");
	await flush();
	assert.equal(dirty.result, false);
	assert.deepEqual(dirty.saved, []);

	const clean = open([row("alpha")]);
	clean.component.handleInput("esc");
	assert.equal(clean.result, false);
	assert.equal(clean.discards, 0);
});

test("a failed save stays open and shows the error", () => {
	const skills = [row("alpha")];
	const component = new SkillFilterComponent(
		skills,
		{ overrides: {} },
		plain,
		keys(),
		() => {},
		async () => false,
		{
			isHidden,
			isDirty: (initial, current) => isDirty(skills, initial, current),
			toggle: (initial, current, skill) => toggleSkill(skills, initial, current, skill),
			save: () => {
				throw new Error("disk full");
			},
		},
	);
	component.handleInput(" ");
	component.handleInput("enter");
	assert.match(component.render(80).join("\n"), /Failed to save: disk full/);
});

test("slash filters by name and backspace restores the full list", () => {
	const picker = open([row("alpha"), row("alpine"), row("beta")]);
	picker.component.handleInput("/");
	for (const ch of "beta") picker.component.handleInput(ch);
	const filtered = picker.text();
	assert.match(filtered, /\/beta/);
	assert.equal(filtered.includes("alpha"), false);
	assert.match(filtered, /beta\s+visible/);

	for (let i = 0; i < 5; i++) picker.component.handleInput("backspace");
	assert.match(picker.text(), /alpha\s+visible/);
	assert.match(picker.text(), /beta\s+visible/);
});

test("a duplicate name shows its path in the detail", () => {
	const picker = open([row("docs", false, "a/SKILL.md", "shared"), row("docs", false, "b/SKILL.md", "shared")]);
	assert.match(picker.text(), /shared \(a\/SKILL.md\)/);
});

test("page down moves a long list by a page", () => {
	const skills = Array.from({ length: 12 }, (_, index) => row(`skill-${String(index).padStart(2, "0")}`));
	const picker = open(skills);
	assert.match(picker.text(), /\(1\/12\)/);
	picker.component.handleInput("pageDown");
	assert.match(picker.text(), /\(11\/12\)/);
});
