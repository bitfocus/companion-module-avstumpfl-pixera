# companion-module-avstumpfl-pixera

[Bitfocus Companion](https://bitfocus.io/companion) module for [AV Stumpfl PIXERA](https://avstumpfl.com/en/pixera), using PIXERA's JSON/TCP API (default port 1400).

For setup and the full list of actions, feedbacks, variables and presets, see [companion/HELP.md](companion/HELP.md). Companion shows the same help next to the connection.

## Requirements

| Module | Companion      | Notes                                                |
| ------ | -------------- | ---------------------------------------------------- |
| 5.x    | 4.3 or newer   | Current version. Tested against the PIXERA 26.x API. |
| 4.0.0  | older versions | Last version for Companion before 4.3.               |

The programming actions need PIXERA 25 or newer.

## What it does

- **Transport and cues**: play, pause and stop timelines, go to or fade to cues, timecodes and cue numbers, next/previous cue.
- **Live state**: PIXERA can push transport changes, applied cues and added/removed cues or timelines as they happen. Timecode and countdown come from polling.
- **Variables**: per timeline (state, timecode, countdown, current and next cue, opacity, preview edit and more), per live system, and the selected timeline, layer and workspace. Each timeline's variables also exist under its PIXERA handle, so they keep working after a rename.
- **Feedbacks**: transport state, current and next cue, live system connected, workspace, preview edit and "countdown under N seconds".
- **Presets**: generated from the connected project. Each timeline gets transport, display and go-to-cue buttons, and the presets are rebuilt when timelines or cues change.
- **Programming actions**: edit cues, set layer opacity and volume, place clips and change their resources, switch the workspace, preview camera and preview edit, and toggle outputs, test pattern and statistics.
- **Stream Deck+ dials**: timeline and layer opacity and layer position, size and rotation, each with a fine and a coarse step, with presets per timeline and for the layer selected in PIXERA.
- **Raw API**: send any PIXERA API command as JSON.

## Development

Needs Node.js 22.

```bash
yarn install
```

To run your working copy, point Companion's developer modules folder to the folder that contains this repository. Companion then loads it in place of the released version and reloads it when files change.

```bash
yarn package
```

builds the module package (`avstumpfl-pixera-<version>.tgz`), the same way the release pipeline does. `npx companion-module-check` checks the manifest and package.

### Layout

| File                 | Contents                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `index.js`           | Module entry: sets up state and the connection                                             |
| `src/Pixera.js`      | TCP connection, pxr1 framing, request/reply helper, discovery, polling and push monitoring |
| `src/actions.js`     | Transport, cue, screen, layer and API actions                                              |
| `src/programming.js` | Programming actions for PIXERA 25+                                                         |
| `src/dials.js`       | Stream Deck+ dial actions, feedbacks, variables and presets                                |
| `src/status.js`      | Workspace, preview edit and countdown feedbacks                                            |
| `src/feedbacks.js`   | Timeline, cue and live system feedbacks                                                    |
| `src/variables.js`   | Variable definitions and values, shared lookups                                            |
| `src/presets.js`     | Generated presets                                                                          |
| `src/config.js`      | Connection settings                                                                        |
| `src/upgrades.js`    | Upgrade scripts for saved buttons                                                          |

New reads from PIXERA should use `pixera.request(method, params)`, which returns a promise with the result. It gives each request its own id, so you don't need to add a numbered reply handler.

## Contributing

Issues and pull requests are welcome on [GitHub](https://github.com/bitfocus/companion-module-avstumpfl-pixera). Please say which PIXERA and Companion versions you use.

## License

MIT, see [LICENSE](LICENSE).
