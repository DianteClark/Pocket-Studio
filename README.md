# Pocket Studio

An offline, all-in-one 2D game engine. Open it, and get a character moving on screen in under 30 seconds. Art, maps, sound, music and logic all live in one project and feed the running game live.

> Status: early development (Milestone 2 in progress: the platformer engine works; the editor comes next). Not usable for making games yet.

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

Run with the arrow keys or WASD and jump with **Space**. **F3** shows performance stats, **F5** restarts, **F8** pauses, and **+1,000** adds a thousand bouncing sprites to stress-test the engine.

## Develop

```
npm test           # unit tests
npm run typecheck
npm run test:e2e   # builds the UI and checks it in real Chromium (screenshots in test-results/)
```

## License

[MIT](LICENSE)
