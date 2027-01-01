import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

function specifiers(file: string): string[] {
	const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
	return [...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1] ?? "");
}

test("model.ts imports only node file modules", () => {
	assert.deepEqual(specifiers("model.ts").sort(), ["node:fs", "node:path"]);
});

test("ui.ts imports only pi-tui", () => {
	assert.deepEqual([...new Set(specifiers("ui.ts"))], ["@earendil-works/pi-tui"]);
});

test("only index.ts imports the coding agent", () => {
	assert.equal(specifiers("index.ts").includes("@earendil-works/pi-coding-agent"), true);
	for (const file of ["model.ts", "ui.ts"]) {
		assert.equal(specifiers(file).includes("@earendil-works/pi-coding-agent"), false, file);
	}
});
