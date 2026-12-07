# Pocket Studio

An offline, all-in-one 2D game engine. Open it, and get a character moving on screen in under 30 seconds. Art, maps, sound, music and logic all live in one project and feed the running game live.

> Status: early development. Milestone 2 (first playable editor) is complete: you can make small games. Milestone 3 in progress: rewind and the debugger work; visual state machines are next.

## Goals

- **Fast iteration.** Under 2 s to launch, under 30 s from new project to something moving, edits apply to the running game without a restart.
- **All in one.** Scene editor, event sheets, pixel art and animation, tilemaps, sound designer and music studio in one app with one undo history.
- **Offline first.** A desktop app (Windows, Mac, Linux). Nothing needs an internet connection.
- **Your files.** Projects are plain folders of text files that work well with Git.
- **No code required, code allowed.** Event sheets for everyone, TypeScript when you want it.

The full plan lives in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Try it

Requires Node.js 20 or newer.

```
npm install
npm run editor     # launch the desktop app with the platformer starter
npm run dev        # or: run the editor UI in your browser at http://localhost:5173
```

The editor opens on the starter level. **New…** (Ctrl+N) starts a fresh project from a starter (Platformer, Top-down, or Blank boxes); every one is playable straight away with F5.

| To… | Do this |
| --- | --- |
| Select | Click an object. Shift-click to add more, or drag a box on empty space. |
| Move | Drag (snaps to the grid; hold **Alt** to place freely). Arrow keys nudge 1 px, **Shift**+arrows a whole cell. |
| Place | Pick an object in the **Objects** panel, then click or drag in the scene. Right-drag erases. **Esc** to stop. |
| Edit | Change position, angle, scale and layer in the panel on the right. |
| Undo / redo | **Ctrl+Z** / **Ctrl+Shift+Z** |
| Duplicate / delete | **Ctrl+D** / **Delete** |
| Pan / zoom | Middle-drag, right-drag or **Space**+drag to pan. **Ctrl**+scroll (or pinch) to zoom. **0** fits the whole scene. |
| Grid snapping | **G** toggles it |
| Tiles | In the **Tiles** section (left), pick the **Ground** terrain and paint: grass tops, edges and corners are picked for you as you go. **B** brush, **R** rectangle, **F** fill; right-drag erases; **Alt**+click picks up the tile under the mouse. **Collision** shows which tiles are solid (red) or one-way (yellow); click a tile to change it. **+ Tile layer** adds a layer, with an existing tileset or a **New tileset…** cut from any image in your project. Painting works while the game runs, too: paint a wall in front of the player and they bump into it. |
| Game rules | Open the **Events** tab (**Ctrl+2**). Each event reads like a sentence: *Hero: On collision with Coin → Coin: Destroy, System: Add 1 to Coins.* Click **+ Event**, pick a condition, then **+ Add action**. Mistakes are flagged as you type. |
| States | Open the **States** tab (**Ctrl+3**) and pick an object. Boxes are states (Idle, Run, Hurt…), arrows say when to switch: click **+ State**, select a state and choose **+ Transition to…**, then pick the condition. Select a state to give it an animation and its own events (*On entering state → play a sound*). Drag boxes to arrange them. While playing, the current state lights up and arrows flash when taken; the debugger shows the inspected object's state and why each arrow was or wasn't taken. The platformer's Hero celebrates with hops once every coin is collected. |
| Tune behaviors | Select an object: under **every copy** you can change its behaviors (speed, jump strength, gravity…) and variables, or add new ones. |
| Play | **F5** or the **Play** button. Arrow keys / WASD to run, **Space** to jump. **Esc** to stop. **P** plays from the mouse position. |
| Rewind | While playing, the bar at the bottom records the last 30 seconds. **F8** pauses; drag the bar to rewind; **,** / **.** step one frame (Shift for 10). **▶** continues from that moment; **⟳ Replay** plays your recorded moves again with any changes you've made since, so you can rewind, tweak the jump, and watch the same attempt. |
| Debug | While playing, **click any object in the game**. The debugger (right) lists every event about it and, for each condition, whether it was true for that object and why, with the real values: *"Not touching any Coin; nearest is 106 px away"*, *"Y = 230.5, needs > 288"*. In the event sheet, conditions get live ✓ / ✗ marks, events that just ran glow, and each shows how often it has run. Hover an event's number and click **●** to pause the game whenever it runs (a breakpoint). Works on rewound frames too. |
| Edit while playing | While playing, click **⧉ Edit while playing**: the editor and game sit side by side and every change (moving things, painting, tuning behaviors, editing events, undo) applies to the running game without restarting. Click the game to control it again. |

Changes save automatically.

## Develop

```
npm test           # unit tests
npm run typecheck
npm run test:e2e   # builds the UI and checks it in real Chromium (screenshots in test-results/)
```

## License

[MIT](LICENSE)
