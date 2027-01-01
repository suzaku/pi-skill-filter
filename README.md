# pi-skill-filter

Toggle which skills [Pi](https://github.com/earendil-works/pi) includes in the system prompt, without editing `SKILL.md`.

Overrides apply to the prompt only. Explicit `/skill:name` commands still work.

## Install

```bash
pi install npm:pi-skill-filter
```

Or from git:

```bash
pi install git:github.com/suzaku/pi-skill-filter
```

## Usage

`/skill-filter` opens a picker sorted by name.

![Skill Filter picker](screenshot.png)

| Key | Action |
| --- | --- |
| `↑` `↓` or `j` `k` | Move |
| `space` | Toggle visibility (not saved yet) |
| `enter` | Save and reload |
| `esc` | Close; asks before discarding unsaved changes |
| `/` | Filter by name |

Subcommands:

```text
/skill-filter list
/skill-filter enable <skill-name>
/skill-filter disable <skill-name>
```

`enable` and `disable` accept an exact name, a case-insensitive name, or a unique prefix. Saving a change reloads Pi so the new visibility is active immediately.

## State

Overrides live in `<agent-dir>/skill-filter.json`, usually `~/.pi/agent/skill-filter.json`:

```json
{
  "version": 1,
  "skillOverrides": {
    "find-docs": "off",
    "weread-skills": "on"
  }
}
```

Each skill name maps to `"on"` or `"off"`. A name left out keeps that skill's own `disable-model-invocation` setting. `"on"` shows a skill even when the skill file would hide it; `"off"` hides it from the prompt.

## Development

```bash
npm ci
npm run check
```

`npm ci` points Git at `.githooks`, so commits run the same `npm run check` as CI, including the unit tests. Skip once with `git commit --no-verify`.

`src/index.ts` is the Pi adapter. `src/model.ts` holds visibility rules and `skill-filter.json`. `src/ui.ts` is the picker and list text, and it does not import Pi.
