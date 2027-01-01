import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	applyFilter,
	completionEntries,
	completionValue,
	createFileStore,
	emptyState,
	isDirty,
	isHidden,
	isSkillCompletionValue,
	isSkillNameArgument,
	resolveSkill,
	type SkillSnapshot,
	skillFilterArgument,
	toggleSkill,
	withVisibility,
} from "../src/model.ts";

function skill(name: string, hidden = false, filePath = `${name}.md`): SkillSnapshot {
	return { name, description: `${name} description`, filePath, disableModelInvocation: hidden };
}

function withTempDir(run: (dir: string) => void): void {
	const dir = mkdtempSync(join(tmpdir(), "skill-filter-"));
	try {
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("missing state file is an empty override map", () => {
	withTempDir((dir) => {
		const loaded = createFileStore(join(dir, "skill-filter.json")).load();
		assert.deepEqual(loaded, { state: { overrides: {} } });
	});
});

test("state file round-trips sorted overrides and leaves no temp file", () => {
	withTempDir((dir) => {
		const path = join(dir, "nested", "skill-filter.json");
		const store = createFileStore(path);
		store.save({ overrides: { zeta: "off", alpha: "on" } });

		assert.deepEqual(store.load(), { state: { overrides: { alpha: "on", zeta: "off" } } });
		assert.equal(
			readFileSync(path, "utf8"),
			`${JSON.stringify({ version: 1, skillOverrides: { alpha: "on", zeta: "off" } }, null, 2)}\n`,
		);
		assert.equal(
			readdirSync(join(dir, "nested")).some((name) => name.endsWith(".tmp")),
			false,
		);
	});
});

test("load rejects unreadable, invalid, and unsupported state files", () => {
	withTempDir((dir) => {
		const unreadable = createFileStore(dir).load();
		assert.equal("error" in unreadable, true);
		if ("error" in unreadable) assert.match(unreadable.error, new RegExp(`^Could not read ${dir}:`));

		const path = join(dir, "skill-filter.json");
		const cases: [string, RegExp][] = [
			["{", new RegExp(`^Skill filter state is not valid JSON: ${path}$`)],
			["[]", new RegExp(`^Skill filter state must be a JSON object: ${path}$`)],
			["null", new RegExp(`^Skill filter state must be a JSON object: ${path}$`)],
			['{"version":2}', new RegExp(`^Unsupported skill filter state version in ${path}$`)],
			['{"version":"1"}', new RegExp(`^Unsupported skill filter state version in ${path}$`)],
			[
				'{"skillOverrides":[]}',
				new RegExp(`^skillOverrides must be an object of skill name to "on" or "off": ${path}$`),
			],
			['{"skillOverrides":{" ": "on"}}', new RegExp(`^skillOverrides has an empty skill name in ${path}$`)],
			[
				'{"skillOverrides":{"docs":"on"," docs ":"off"}}',
				new RegExp(`^skillOverrides names "docs" more than once in ${path}$`),
			],
			[
				'{"skillOverrides":{"docs":true}}',
				new RegExp(`^skillOverrides\\["docs"\\] must be "on" or "off" in ${path}$`),
			],
		];
		for (const [raw, pattern] of cases) {
			writeFileSync(path, raw);
			const loaded = createFileStore(path).load();
			assert.equal("error" in loaded, true, raw);
			if ("error" in loaded) assert.match(loaded.error, pattern, raw);
		}
	});
});

test("load accepts a missing skillOverrides field and ignores unknown fields", () => {
	withTempDir((dir) => {
		const path = join(dir, "skill-filter.json");
		writeFileSync(path, '{"version":1,"extra":true}\n');
		assert.deepEqual(createFileStore(path).load(), { state: { overrides: {} } });
	});
});

test("save throws when the parent path is not a directory", () => {
	withTempDir((dir) => {
		const parent = join(dir, "not-a-dir");
		writeFileSync(parent, "file");
		assert.throws(() => createFileStore(join(parent, "skill-filter.json")).save(emptyState()));
	});
});

test("isHidden lets an override replace the skill file, and applyFilter mutates only overridden skills", () => {
	const shown = skill("shown");
	const hiddenByFile = skill("hidden-by-file", true);
	const forcedOn = skill("forced-on", true);
	const forcedOff = skill("forced-off");
	const state = { overrides: { "forced-on": "on" as const, "forced-off": "off" as const } };

	assert.equal(isHidden(shown, state), false);
	assert.equal(isHidden(hiddenByFile, state), true);
	assert.equal(isHidden(forcedOn, state), false);
	assert.equal(isHidden(forcedOff, state), true);

	const skills = [shown, hiddenByFile, forcedOn, forcedOff];
	applyFilter(skills, state);
	assert.deepEqual(
		skills.map((item) => [item.name, item.disableModelInvocation]),
		[
			["shown", false],
			["hidden-by-file", true],
			["forced-on", false],
			["forced-off", true],
		],
	);
});

test("an undone toggle adds no override, and a real change keeps one", () => {
	const skills = [skill("alpha"), skill("beta", true)];
	const initial = emptyState();

	const flipped = toggleSkill(skills, initial, initial, skills[0]);
	assert.deepEqual(flipped, { overrides: { alpha: "off" } });
	assert.equal(isDirty(skills, initial, flipped), true);

	const undone = toggleSkill(skills, initial, flipped, skills[0]);
	assert.deepEqual(undone, { overrides: {} });
	assert.equal(isDirty(skills, initial, undone), false);
});

test("a shared name keeps the override when the files do not start equally visible", () => {
	const visible = skill("docs", false, "a.md");
	const hidden = skill("docs", true, "b.md");
	const skills = [visible, hidden];
	const next = toggleSkill(skills, emptyState(), emptyState(), visible);
	assert.deepEqual(next, { overrides: { docs: "off" } });
	assert.deepEqual(toggleSkill(skills, emptyState(), next, visible), { overrides: { docs: "on" } });
});

test("an undone toggle restores the override that was already saved", () => {
	const skills = [skill("alpha")];
	const initial = { overrides: { alpha: "off" as const } };
	const visible = toggleSkill(skills, initial, initial, skills[0]);
	assert.deepEqual(visible, { overrides: { alpha: "on" } });
	assert.deepEqual(toggleSkill(skills, initial, visible, skills[0]), initial);
});

test("withVisibility overwrites one name and leaves the others", () => {
	const next = withVisibility({ overrides: { beta: "on" } }, "alpha", false);
	assert.deepEqual(next, { overrides: { beta: "on", alpha: "off" } });
});

test("resolveSkill prefers exact, then case, then a unique prefix", () => {
	const skills = [skill("find-docs"), skill("Find"), skill("other")];

	assert.equal(resolved(skills, "Find")?.name, "Find");
	assert.equal(resolved(skills, "find")?.name, "Find");
	assert.equal(resolved(skills, "oth")?.name, "other");
	assert.equal(resolved([skill("Alpha")], "alpha")?.name, "Alpha");
	assert.equal(
		errorOf(resolveSkill(skills, "missing")),
		'Skill not found: "missing". Use /skill-filter list to see available skills.',
	);
});

test("resolveSkill reports every distinct name when a query is ambiguous", () => {
	const duplicates = [skill("docs", false, "a.md"), skill("docs", true, "b.md")];
	assert.equal(
		errorOf(resolveSkill(duplicates, "docs")),
		'Skill name "docs" matches multiple skills: docs. Use the full name.',
	);

	const prefixes = [skill("alpha"), skill("alpine")];
	assert.equal(
		errorOf(resolveSkill(prefixes, "alp")),
		'Skill name "alp" matches multiple skills: alpha, alpine. Use the full name.',
	);
});

test("skill-filter argument text is only the text after the command on the first line", () => {
	const typed = "/skill-filter enable fi";
	assert.equal(skillFilterArgument([typed], 0, typed.length), "enable fi");
	const spaced = "  /skill-filter ";
	assert.equal(skillFilterArgument([spaced], 0, spaced.length), "");
	assert.equal(skillFilterArgument(["/skill-filter"], 0, 13), undefined);
	assert.equal(skillFilterArgument(["/other enable"], 0, 13), undefined);
	assert.equal(skillFilterArgument(["/skill-filter enable"], 1, 8), undefined);
	assert.equal(skillFilterArgument(["/skill-filter enable"], 0, 4), undefined);
});

test("completion entries follow the subcommand, then only skills that command can change", () => {
	const skills = [
		{ name: "hidden-skill", description: "secret", hidden: true },
		{ name: "visible-skill", description: "public", hidden: false },
		{ name: "other-hidden", hidden: true },
	];

	assert.deepEqual(
		completionEntries("", skills).map((entry) => entry.name),
		["list", "enable", "disable"],
	);
	assert.deepEqual(
		completionEntries("en", skills).map((entry) => completionValue(entry)),
		["enable "],
	);
	assert.deepEqual(completionEntries("nope", skills), []);
	assert.deepEqual(
		completionEntries("enable ", skills).map((entry) => entry.name),
		["hidden-skill", "other-hidden"],
	);
	assert.deepEqual(
		completionEntries("disable hid", skills).map((entry) => entry.name),
		[],
	);
	assert.deepEqual(
		completionEntries("disable vis", skills).map((entry) => [entry.name, completionValue(entry)]),
		[["visible-skill", "disable visible-skill "]],
	);
	assert.deepEqual(completionEntries("list ", skills), []);
	assert.deepEqual(completionEntries("enable hidden-skill ", skills), []);
	assert.equal(isSkillNameArgument("enable "), true);
	assert.equal(isSkillNameArgument("enable"), false);
	assert.equal(isSkillNameArgument("list "), false);
	assert.equal(isSkillCompletionValue("enable hid", "hidden-skill", "enable hidden-skill "), true);
	assert.equal(isSkillCompletionValue("enable hid", "hidden-skill", "enable hidden-skill"), false);
});

function resolved(skills: readonly SkillSnapshot[], query: string): SkillSnapshot | undefined {
	const result = resolveSkill(skills, query);
	return "skill" in result ? result.skill : undefined;
}

function errorOf(result: { skill: SkillSnapshot } | { error: string }): string {
	if ("error" in result) return result.error;
	throw new Error(`expected an error, resolved ${result.skill.name}`);
}
