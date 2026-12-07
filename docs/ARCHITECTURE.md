# Pocket Studio architecture

An offline, all-in-one 2D game engine where someone gets a character moving on screen within 30 seconds of opening it, and every tool (art, maps, sound, music, logic) feeds the running game live. Version 1 is 2D only.

## Principles

1. **Moving on screen beats configuring.** Any step between an idea and seeing it run needs a strong reason.
2. **One project, one world.** Art, maps, sound, music and logic share one project and one undo history.
3. **The game is always running.** The editor and the game share one engine core; changes apply live.
4. **Readable at 50 lines and at 5,000.** The logic system has to scale.
5. **Show why, not just what.** The engine explains its own behaviour (the "why didn't it fire?" debugger).
6. **Offline first.** Online services are optional extras.
7. **Your files, your format.** Plain text files in a normal folder, Git-friendly.
8. **Escape hatch, never a requirement.** TypeScript is available, never needed.

## Shape of the system

```
 Editor app (Electron)
   scene editor · events + state machines · debugger + rewind · data/UI editor
   pixel + animation · map editor · sound designer · music studio
            │ live edits, no restart
            ▼
 Engine core (packages/runtime) ── shared ──┐
   scenes · objects · behaviors · events     │
   renderer · physics · audio · input        │
     ▲              │                        │
     │ loads        │ previews               │ exports
 Project folder   Live preview          Exported game
 (packages/format) (in the editor)      (core + project, no editor)
```

## Tech stack

| Layer | Choice |
| --- | --- |
| App shell | Electron (same Chromium everywhere, so graphics and audio match across OSes) |
| Language | TypeScript, strict |
| Rendering | Custom WebGL2 sprite batcher; pixel-art mode renders at logical resolution then integer-scales |
| Audio | Web Audio + AudioWorklets (Milestone 4) |
| Physics | Hand-tuned character movement; Box2D (WASM) for rigid bodies later |
| Builds | Vite (UI), esbuild (Electron main) |
| Tests | Vitest (logic), real-Chromium smoke test, Electron self-test |

## Project format (version 2)

```
MyGame/
  project.json        name, resolution, start scene, pixel-art mode, colours, global variables
  scenes/*.json       one per scene: layers → placed instances; which event sheet runs
  objects/*.json      one per object type: sprite sheet + animations, a placeholder box, or text; behaviors; variables
  events/*.json       event sheets: events (conditions → actions, sub-events), groups, comments
  art/, audio/ …      assets, referenced by project-relative path
  .engine/            caches; safe to delete, ignored by Git
```

Version 1 projects (no events, no globals) upgrade automatically on load.

Stable ids for everything, sorted pretty-printed JSON, a format version with automatic migrations, and validation that reports every problem with file, path and a plain-language message.

## Runtime

- Fixed 60 Hz logic with interpolated rendering; deterministic (seeded RNG), which rewind and replays will rely on.
- Scenes → layers → instances. Object types are sprites (sprite sheets with named animations) or boxes (placeholders).
- Behaviors add abilities. Built in so far: `platformer` (run, jump, gravity, coyote time, jump buffering, variable jump height), `solid` (full or one-way), `cameraFollow`, `eightDirection`, `bounce`, `rotate`, `stayInScene`.
- Collision: axis-separated movement against solids, sub-stepped so fast objects can't tunnel through thin platforms.
- Camera: follows with smoothing, clamped to the scene; each layer has its own parallax.
- Input is mapped to named actions (`left`, `jump`) and latched once per tick.
- Budgets: 5,000 moving sprites at 60 fps on a mid-range laptop; under 1 MB of engine code in a web export before assets (currently ~21 KB including the editor UI).

## Live editing

While a game runs, the editor can sit beside it. Every edit goes through the same document model as always, and the running game receives the edited project: `World.hotReload` compares it with what's running and patches only what changed. Moved objects move; new ones appear; deleted ones vanish; collected coins stay collected; object types swap in place, with behaviors rebuilt but keeping their momentum (`getState`/`setState`); edited events recompile; global variables keep their current values, and new ones start at their starting value. Nothing restarts.

## Debugger

`EventTracer` (`packages/runtime/src/events/trace.ts`) records, per tick, which events were checked and ran, every condition's result, and for object conditions each object's verdict with a plain-language explanation built from the real values. Conditions write explanations only when tracing (`ctx.check`), and stop once a condition's record holds 64 objects, so tracing stays within the logic budget. Rewind re-creates traces for past ticks (with run counts and breakpoints paused). In the editor, `debug-model.ts` turns a trace into "why" rows for one object; `debug-panel.ts` shows them; the event sheet shows live ✓/✗ marks, glows and run counts; breakpoints pause the game the tick an event runs.

## Rewind

`Timeline` (`packages/runtime/src/rewind.ts`) records the controls held each tick (a few bytes) and a full `World.saveState()` snapshot every 30 ticks, for the last 30 seconds. Seeking restores the nearest snapshot before the target and re-simulates the recorded input; because the engine is deterministic, the result is identical. Anything stateful must therefore be saveable: behaviors via `getState`/`setState`, stateful event conditions via `CompileInfo.state()` (never closure variables), and rebuilding behaviors must not consume random numbers. **Replay** plays the recorded input again against the current project, so a live edit made after rewinding shows its effect on the same attempt.

## Events

Event sheets are the no-code logic: each event is "when all these conditions are true, do these actions", with optional sub-events that only run when their parent does.

- **Catalog** (`packages/runtime/src/events/catalog.ts`): every condition and action describes itself (name, help text, parameters, the sentence shown in the sheet) and compiles itself into a closure. The editor builds its pickers from the same entries, so the two can't disagree.
- **Picking**: object conditions narrow down which copies of an object the actions apply to ("On collision with Coin" → destroy *that* coin). Sub-events inherit the picks.
- **Triggers** (⚡) fire once at a moment: start of scene, button pressed, collision begins.
- **Expressions** (`events/expr.ts`): `"Coins: " + Coins`, `Hero.X - 16`, `random(1, 6)`, `Lives <= 0 ? "Game over" : ""`. Compiled once to closures (no `eval`); names are checked at compile time and errors are explained in plain words.
- **Problems** (unknown names, missing objects) are reported with event numbers. The editor flags them as you type; when playing, only the broken events are skipped.
- **Globals** live on the Game and survive "Restart scene" and scene changes.

## State machines

An object type can have a state machine (`stateMachine` in its object file, format v3): states (Idle, Run, Hurt…), each with its own small event list and optional animation, and arrows (transitions) whose conditions say when to move. Every copy is in exactly one state (`Instance.state`, `stateTime`), saved in snapshots so rewind replays it exactly. Each tick the runner first runs every machine, per copy: arrows leaving the current state (or from "Any state") are checked in order and the first that passes moves it, then the current state's events run with that copy already picked. The scene's event sheet runs after, and can ask about states ("Is in state", "Time in state", `Hero.State`) or force one ("Go to state"). "On entering state" fires the tick a copy enters. Traced conditions carry the `owner` copy, so the debugger can say which arrow was taken, or which condition held it back, for the object being inspected. In the editor, `states-view.ts` draws the diagram and reuses the event sheet view (`EventsView` with an `EventSource`) for each state's events.

## Tiles

A layer can hold a tile grid (`tiles` on the layer, format v4) drawn under its objects. Tiles come from a **tileset** (`tilesets/*.json`): an image cut into a grid, per-tile collision (`solid` or `oneWay`), and **terrains** for auto-tiling. A terrain lists 16 tiles, one per combination of same-terrain neighbours (up 1, right 2, down 4, left 8); painting or erasing re-picks the tile of each changed cell and its neighbours (`fixTerrain` in `packages/format/src/tiles.ts`, shared by the editor and the runtime). Grids are stored one string per row (`"6 14 14 12 . . 2"`), so Git diffs show which rows of a map changed.

At runtime each tile layer is a `TileMap` (`packages/runtime/src/tiles.ts`). Collision checks solid tiles in the cells an object overlaps, through the same `solidOverlapping` as solid objects, so every movement behavior collides with tiles for free; only layers with parallax 1 collide. Events can read and change tiles (*Tile at position*, *Set tile*, *Erase tile*); tile grids are part of snapshots, so rewind restores them, and live edits apply only the cells the editor changed, keeping tiles the game dug out or placed. In the editor, `tiles-model.ts` holds the painting logic (brush, rectangle, flood fill, eyedropper), `tile-palette.ts` the panel and the New tileset dialog.

## Milestones

| | Milestone | Playable result |
| --- | --- | --- |
| M1 | Foundation: repo, format, runtime core, Electron shell | Test scene of sprites moving at 60 fps, loaded from a project folder |
| M2 ✓ | First playable editor: platformer engine, scene editor, event sheets, live editing, new projects from starters | A starter platformer with a character moving within 30 s of a new project (measured: ~1.5 s of app time) |
| M3 ✓ | Debugger, state machines, rewind | The "why didn't it fire?" inspector on real games |
| M4 | Maps and audio: tilemap editor ✓, sound designer, music studio | Full levels with sound and music, edited while the game runs |
| M5 | Art tools: pixel + animation editor, paint mode, asset browser | A game whose every asset was made inside the engine |
| M6 | Content, polish, export: data/dialogue, UI designer, game-feel presets, exporters | A finished game shipped to players |
