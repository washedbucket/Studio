# Cascade Studio

Creative and office apps in one local desktop app: Photo, Vector, Develop, Video, Motion, Audio, 3D, Design, Layout,
Library, Docs, Sheets, Slides, PDF and Notes. Everything runs on this computer; files stay where you put them.

## Builds

The same source builds four kinds of app.

| Build | Command (from the repository root) | What is in it |
| --- | --- | --- |
| Cascade Studio | `cargo build --release -p cascade-studio-app` | Every app, with AI: vision-language questions about images, video and 3D; text and image to 3D; photos to 3D; speech; AI design and writing |
| Cascade Studio (no AI) | `cargo build --release -p cascade-studio-app --no-default-features` | Every app, with no AI command, menu or panel, and none of the harness, engine or SE linked in |
| A single app | `CASCADE_STUDIO_APP=photo cargo build --release -p cascade-studio-app` | One app (here Cascade Photo) with its AI commands, and no app switcher |
| A single app (no AI) | `CASCADE_STUDIO_APP=photo cargo build --release -p cascade-studio-app --no-default-features` | One app (Cascade Photo Lite) with no AI and no app switcher |

Every app is also a binary of its own, built side by side with `--features standalone`: `cascade-photo`,
`cascade-vector`, `cascade-develop`, `cascade-video`, `cascade-motion`, `cascade-audio`, `cascade-3d`,
`cascade-design`, `cascade-layout`, `cascade-library`, `cascade-docs`, `cascade-sheets`, `cascade-slides`,
`cascade-pdf`, `cascade-notes` and `cascade-whiteboard`:

```sh
cargo build --release -p cascade-studio-app --features standalone --bin cascade-photo
```

`CASCADE_STUDIO_APP` takes an app id: `photo`, `vector`, `develop`, `video`, `motion`, `audio`, `model` (3D),
`design`, `layout`, `library`, `docs`, `sheets`, `slides`, `pdf` or `notes`. For installers with their own name, pass
Tauri a configuration override, as the release workflow does:

```sh
cd cascade-studio/app/src-tauri
CASCADE_STUDIO_APP=photo npx @tauri-apps/cli build \
  --config '{"productName":"Cascade Photo","mainBinaryName":"cascade-photo","identifier":"dev.cascade.photo"}' \
  -- --no-default-features
```

How the builds differ inside: the `ai` Cargo feature links the harness (`cascade-cli`) and its AI commands; the shell
serves `ui/js/flavor.js` with `window.CASCADE_AI` and `window.CASCADE_STUDIO_APP` for the build, and the interface
leaves out every command whose category is AI or whose id has an `ai` part, every menu named AI and the AI panels.

## Folders

| Path | What it holds |
| --- | --- |
| `app/src-tauri/` | The Tauri shell: file access, media decoding and encoding, PDF, notes, the AI commands (AI build) |
| `app/ui/` | The interface: one folder per app under `ui/js/`, shared controls in `ui/js/ui.js`, commands in `ui/js/commands.js` |
| `crates/modeling/` | The 3D core: meshes, editing operators, modifiers, UV unwrapping |
| `crates/io/` | 3D file formats: glTF, FBX, OBJ, COLLADA, USD, STL, PLY, X3D, VRML, 3DS |
| `crates/session/` | The 3D scene session the shell drives, with undo and Play mode |
| `crates/engine/` | The game engine and its standalone player ([README](../README.md)) |
| `crates/notes/` | Notes vaults: Markdown files with wikilinks, backlinks, a graph and search |
| `docs/` | Design notes |

The full feature list of each app is in [app/README.md](../app/README.md).

## Extending Studio

Scripts can add commands, menus and tools through `window.Cascade`. Each app exposes an
API, such as the Photo app's `activeLayerImageData` and `replaceActiveLayer`. Scripts are installed as profile mods:
the source comments are the full guide.

## License

License: BSD 3-Clause, see [LICENSE.md](../LICENSE.md). No warranty.
