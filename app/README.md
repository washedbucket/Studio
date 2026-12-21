# Cascade Studio app

Photo, vector, video, motion, audio, 3D, design, office and notes apps in one local desktop app. A Tauri 2 shell
(Rust, `src-tauri/`) and a dependency-free interface in `ui/` (ES modules, no build step). See
[../README.md](../README.md) for the builds (with AI, without AI, single apps) and the license.

## Run

From the repository root:

```sh
cargo run --release -p cascade-studio-app                          # with AI (GPU backend on; --features cuda for CUDA)
cargo run --release -p cascade-studio-app --no-default-features    # without AI
CASCADE_STUDIO_APP=photo cargo run --release -p cascade-studio-app --no-default-features   # Cascade Photo alone
cargo test --release -p cascade-studio-app                         # shell tests
```

Linux needs the WebKitGTK 4.1 development packages (the same ones Tauri documents).

### UI development in a browser

```sh
cd cascade-studio/app/ui && python3 -m http.server 8765
# open http://127.0.0.1:8765/
```

In a plain browser the 3D modeling core is not available (it runs in the desktop app), the file system is an in-memory stand-in ("Add from computer…" in the file chooser), video export records WebM in real time, and only the simple audio effects run (the rest need the Rust DSP of the desktop app).

## Interface

- macOS-style window: traffic lights, menu bar, menus and right-click context menus that look and behave like NSMenu (keyboard navigation, type-to-select, submenus, shortcut glyphs), sheets that slide from the title bar, toasts and popovers.
- Finder-style file chooser drawn by the app: Favorites and Recent sidebar, back/forward, breadcrumbs, list and icon views, column sorting, search, new folder, rename, hidden files, "Go to Folder" (⇧⌘G), type filters, save with a replace prompt. It remembers the last folder for each purpose.
- Godot-style editor panels and controls: resizable split docks whose sizes and tabs are remembered, spin sliders (drag to change, click to type, Shift for fine and Ctrl for coarse steps, simple expressions like `12*2`), command palette (⇧⌘P or ⌘K), quick open (⌘P), and shortcuts you can rebind (Settings ▸ Keyboard Shortcuts).
- Cascade look: the palette, Cascade Sans and Cascade Grotesk type and rounded controls of Cascade Studio (`ui/css/cascade.css`), in dark and light; on a Mac the system SF Pro, elsewhere the bundled Inter (SIL OFL, `ui/assets/fonts`), with AppKit sizes and tracking. `cascade-studio --app <photo|video|docs|…> [files]` opens an app directly, as Cascade's sidebar does.
- macOS motion: menus blink the chosen item and fade out, sheets slide down from the title bar and back up, popovers spring from their anchor with an arrow, notifications slide in like Notification Center banners, segmented controls and the workspace switcher slide their selection, switches spring, focus rings grow in, the command palette opens like Spotlight, and scrollbars appear only on hover. Settings ▸ Animations (and the system's Reduce Motion) turns them off.
- Light, dark and auto themes with a choice of accent colour and three interface sizes. Autosave keeps recovery copies and offers them back after a crash.
- Workspaces load on first use: Photo (⌥⌘1), Video (⌥⌘2), Audio (⌥⌘3), 3D (⌥⌘4) and Design (⌥⌘5).

## Photo

- Layers: pixel, text, shape, colour fill and adjustment layers. 16 blend modes, opacity, locks, layer masks (paint on them, density, feather, invert, apply), clipping masks, and layer styles (drop shadow, stroke, outer glow). Merge down, merge visible, flatten.
- Tools: move (auto-select, Alt duplicates), rectangular and elliptical marquee, lasso, polygonal lasso, magic wand, crop with ratios, eyedropper, spot healing, clone stamp, brush and pencil (pressure, flow, hardness, blend mode), eraser, gradient (linear, radial, angle, reflected), paint bucket, dodge/burn, type, shapes, hand and zoom. Grouped tools work  as usual (right-click or long-press; Shift+key cycles).
- Selection: add, subtract and intersect, colour range, feather, expand, contract, border, smooth, inverse, reselect, and loading a layer's transparency (⌘-click its thumbnail).
- Adjustments, destructive or as adjustment layers: Brightness/Contrast, Levels with histogram, Curves editor with presets, Exposure, Vibrance, Hue/Saturation, Color Balance, Black & White, Photo Filter, Invert, Posterize, Threshold, Gradient Map, Shadows/Highlights, Desaturate, Auto Tone/Contrast/Color, Equalize.
- Filters with live preview: Gaussian, motion and box blur; Unsharp Mask, Sharpen, High Pass; Add Noise, Median, Despeckle; Twirl, Ripple, Spherize; Emboss, Find Edges, Pixelate, Posterize; Clouds and Vignette.
- Free Transform (⌘T): scale, rotate, flip, with numeric fields. Image Size (Lanczos), Canvas Size with anchor, rotate/flip canvas, crop to selection, trim.
- Rulers with draggable guides, grid, pixel grid, Navigator, Info, histogram, History panel (click to jump), Color panel with swatches. Multiple documents in tabs.
- Vector layers:
  - Pen (P): click for corners, drag for smooth curves, click the first point to close; on an existing path it adds or deletes points
  - Direct Selection (A): move anchors and Bezier handles (Alt breaks a smooth point), box-select points, nudge, delete, double-click to switch corner/smooth; Convert Anchor Point
  - the Shape tool draws editable paths (rectangle with rounded corners, ellipse, polygon, star, line)
  - fill none, solid, linear or radial gradient; stroke with width, cap, join and dashes; per-path opacity
  - compound paths with even-odd holes (⌘8), make selection from path (⌘⏎), make path from selection, convert shape layers to paths
  - Free Transform keeps vector layers sharp (it transforms the paths), and so does Image Size
- Files: open PNG/JPEG/WebP/GIF/BMP/AVIF and SVG (as editable paths); place SVG into a document; open Photoshop `.psd` layers; save layered `.cascadeimg` projects; export PNG/JPEG/WebP with quality and scale, or SVG (vector layers as paths, other layers as images).

## Video

- Project bin, Source monitor (In/Out, Insert `,` and Overwrite `.`), Program monitor, Effects browser, Effect Controls, Lumetri Color and Audio Mixer.
- Timeline: tools for selection, track select forward, ripple, razor, slip, hand and zoom. Trimming stays within the media, with snapping, linked audio/video, Alt-drag duplicate, track targeting, lock/mute/solo/hide, markers, In/Out, ripple delete, add edit (⌘K), and ripple trim to the playhead (Q/W). J/K/L, arrow-key frame steps, edit-point navigation, and a zoom to sequence. Drag media from the bin or the desktop onto a track.
- Motion (position, scale, rotation, anchor point), opacity and blend mode, all with keyframes. Speed/duration, reverse, titles and lower thirds. Transitions: cross dissolve, dip to black or white, wipe and slide. Clip effects: blur, sharpen, B&W, sepia, mosaic, crop and chroma key.
- Animation:
  - every keyframe has its own interpolation: Linear, Easy Ease (F9), Ease In/Out (Shift+F9 / ⌘⇧F9), Hold, custom Bezier, Overshoot, Bounce and Elastic
  - a **Graph Editor** tab shows the value curves: drag keyframes in time and value, drag Bezier handles, double-click to add a keyframe, right-click for interpolation; the timeline shows keyframe diamonds for every animated property
  - shape layers (rectangle, ellipse, polygon, star, line) with fill, stroke and animatable **trim paths** (draw on)
  - text animators by character, word or line: typewriter, fade, rise, pop, tracking, blur and slide, for both in and out
  - one-click presets written as editable keyframes: fade in/out, Ken Burns zoom, slide in/out, pop, spin, bounce drop, elastic, draw on
  - Wiggle effect (camera shake) for position, rotation and scale
- Colour: temperature, tint, exposure, contrast, highlights, shadows, saturation and vibrance. Lift/Gamma/Gain colour wheels, vignette, `.cube` LUTs, copy/paste grade, and live waveform and vectorscope.
- Audio inside the video editor: waveforms on the clips, a clip-gain rubber band you can drag (Ctrl/⌘-click adds volume keyframes), fade handles, pan, and crossfades. Each track has a fader, pan, mute/solo, meters, and an effect chain (EQ, compressor, reverb, delay, limiter); the master bus has one too. You can normalise a clip to a LUFS target, or open it in the Audio workspace.
- Export: frame-accurate rendering through a WebGL2 compositor. H.264 is encoded with WebCodecs, which uses the hardware encoder where the system has one, or with the built-in Rust H.264 encoder. Audio is AAC through WebCodecs. The Rust shell muxes the MP4. You can also export WAV of the mix or a PNG of the current frame. Projects are saved as `.cascadevid`.

## Audio (Audition waveform editor)

- Sample-accurate editing with compact undo, an overview bar, zoom down to individual samples, a spectral frequency display, markers and multiple files.
- Cut, copy, paste, mix paste, delete, crop, silence and insert silence.
- Effects (Rust DSP):
  - level and dynamics: amplify, peak normalize, match loudness (−14/−16/−23/−24 LUFS with a true-peak limit), compressor, hard limiter, noise gate
  - parametric EQ with presets
  - noise print plus noise reduction
  - reverb and echo
  - stretch with the pitch kept, and pitch shift with the duration kept
  - sample-rate conversion, mono/stereo conversion, reverse, invert, DC removal
  - fades with five curve shapes
- EBU R128 loudness panel (integrated, LRA, true peak, sample peak, max short-term/momentary), level meters, and microphone recording.
- Export as WAV 16-bit (dithered), 24-bit or 32-bit float, or as M4A/AAC.

## 3D (Blender layout and keys)

- Viewport like Blender's:
  - an infinite grid that fades with distance and follows orthographic front and side views
  - an orange outline around selected objects (lighter for the active one)
  - solid mode with studio lighting that turns with the view, coloured by material, object (random), a single colour or texture
  - Material Preview: physically based shading with a sky and a sun
  - wireframe that shows polygon edges, not triangles; overlays for wireframe, face orientation, statistics and text info
- Navigation:
  - gizmo with clickable axes (click again for the opposite side), a draggable ball, and zoom, pan and perspective buttons
  - smooth view changes and automatic orthographic in axis views
  - numpad views and 15° orbit steps (2/4/6/8), opposite view (9)
  - pie menus for shading (Z) and views (`)
- Tools: Select Box, Tweak, Cursor, and Move, Rotate, Scale and Transform gizmos (axis arrows, plane handles, rotation rings).
- 3D cursor: Shift+right-click or the Cursor tool. New objects are added at the cursor. Shift+S snaps the cursor or the selection; the cursor can be the pivot.
- Object and Edit modes (Tab), vertex/edge/face selection (1/2/3), box select, A / Alt+A / ⌘I, select more/less/linked, and edge loop/ring under the pointer. Hide (H), hide others (Shift+H) and reveal (Alt+H).
- G/R/S modal transforms:
  - X/Y/Z constrain to an axis, Shift+X/Y/Z lock a plane
  - typed values and snapping (Ctrl, or always on with Shift+Tab)
  - proportional editing (O; scroll or PageUp/PageDown to change the radius)
  - Esc or right-click cancels
- Editing: E extrude, I inset, ⌘B bevel, ⌘R loop cut, subdivide, merge (M), dissolve, fill (F), bridge, spin, poke, smooth, triangulate/quads, separate (P), duplicate (Shift+D), join (⌘J). An "Adjust Last Operation" panel lets you change an operator's parameters after running it.
- Primitives: plane, cube, circle, UV sphere, ico sphere, cylinder, cone, torus and grid.
- Modifiers: mirror, subdivision surface, array, solidify, bevel and decimate. You can reorder, toggle or apply them.
- Materials: base colour, metallic, roughness, emission and texture, assigned per face.
- UV: unwrap, smart project, cube projection, seams, and seams from sharp edges, with a UV overlay.
- Files: `.sedit` scenes. Import and export follow Blender's list, with up axis, scale and "selected only" options. Textures are embedded where the format allows, otherwise written next to the model.

| Format | Import | Export |
|---|---|---|
| glTF 2.0 (`.glb`, `.gltf` + `.bin`, embedded data) | ✓ | ✓ |
| FBX (binary 7.x and ASCII in; binary 7.4 out; units and axes) | ✓ | ✓ |
| Wavefront OBJ with MTL materials and textures | ✓ | ✓ |
| COLLADA `.dae` | ✓ | ✓ |
| USD: `.usda`, `.usdz` (and text `.usd`) | ✓ | ✓ |
| STL, Stanford PLY | ✓ | ✓ |
| X3D (`.x3d`), VRML 2.0 (`.wrl`) | ✓ | X3D |
| 3D Studio `.3ds` | ✓ | ✓ |

Drop model files from the desktop onto the viewport to add them to the scene.

## Design

- Infinite canvas with pages. Tools: Move (V), Frame (F, with device presets), Rectangle (R), Ellipse (O), Line (L), Text (T), Hand (H), and Place Image (⇧⌘K).
- Picking: children of top-level frames are picked directly; double-click enters groups and edits text; ⌘-click picks the deepest layer; Esc selects the parent.
- Editing:
  - drag to move with smart guides that snap to edges and centres of siblings and the parent
  - Alt-drag duplicates; dropping a layer on another frame moves it inside
  - eight resize handles: Shift keeps proportions, Alt resizes from the centre
  - align and distribute; group (⌘G), frame selection (⌥⌘G), ungroup, arrange, hide and lock
- Auto layout (⇧A): direction, gap, padding, alignment, distribution and wrap. Children are Fixed, Hug or Fill, or absolutely positioned. It is real flexbox, so text reflows like in a browser.
- Components (⌥⌘K) and instances from Assets. Text overrides are edited by double-clicking inside an instance. Instances can be detached, and their overrides reset.
- Styles:
  - fills (solid, linear, radial, image), each with its own opacity
  - inside strokes, corner radius, opacity and blend
  - drop and inner shadows, layer blur and background blur
  - text: font, size, weight, line height, letter spacing, alignment, auto or fixed width, italic, underline, upper case
- Prototype tab:
  - on-click links to frames, or Back, with instant, dissolve, slide or push animations
  - connection arrows on the canvas, and a flow starting point
  - ▶ Present (⌥⌘⏎) plays the prototype full screen
- Code tab: the CSS and HTML of the selected layer. Export layers as PNG or JPEG (1×, 2×, 3×), SVG or HTML, or all frames as one HTML page. Designs are saved as `.cascadedesign` files.
- AI (local language and vision models):
  - **Generate Design** turns a description into frames with auto layout, text and shapes at a chosen device size
  - **Rewrite Text** makes the selected text shorter, longer, friendlier or more formal, fixes grammar, or translates it
  - **Review Design** asks a vision model for UX and accessibility feedback on a frame

## AI (the Cascade engine, on this computer)

The AI build gives every workspace an **AI** menu backed by the Cascade engine's local models; the no-AI build has
none of what this section describes. Models are kept in the Cascade workspace (`CASCADE_WORKSPACE`, or Cascade's data folder) and shared with the Cascade desktop app. **AI ▸ AI Models…** shows what is installed and downloads the image-to-3D models.

- **Vision-language** (a GGUF model with its `mmproj` projector next to it, e.g. Qwen2-VL, SmolVLM, InternVL, LLaVA): a floating **Ask** panel that stays open while you edit, streams the answer, and has quick prompts (describe, caption, alt text, tags, read text, critique). The last model stays loaded.
  - Photo: describe or ask about the image or only the selection.
  - Video: describe or ask about the frame at the playhead, or about the selected clip (sampled frames); the answer can be added as a title or lower third.
  - 3D: describe or ask about the viewport.
- **Text to 3D** (any local instruct GGUF language model): describe an object. The model writes a recipe of parts: boxes, cylinders, lathes, extrusions, tubes and sculpted blobs. The engine builds the recipe into a mesh, and you can refine the last result in words. Larger models give better shapes.
- **Image to 3D** (TripoSR, Hunyuan3D-2 and its mini/fast versions): from the photo, a video frame or an image file, with steps, guidance, detail, face count and seed. The textured GLB lands in the 3D workspace.
- **Voice** (the engines chosen in Cascade's voice settings): transcribe the audio selection or a video clip's audio (as a marker, a title or text), and generate speech into the audio file.

## Extensions (for your own AI tools)

Extensions register through `window.Cascade`:

```js
Cascade.command({ id: "ai.upscale", label: "Upscale ×2", scope: "photo", category: "AI", run: async () => {
  const api = Cascade.workspace("photo").api;
  const img = api.activeLayerImageData();   // ImageData of the active layer
  /* … run a model … */
  api.replaceActiveLayer(result, "AI Upscale");   // undoable
} });
Cascade.menu("photo", "Filter", { label: "AI", submenu: [{ cmd: "ai.upscale" }] });
```

- The Photo API offers `activeLayerImageData`, `compositeImageData`, `selectionImageData`, `replaceActiveLayer`, `addLayer` and `setSelection`.
- The Audio API offers `selection()` (planar Float32 channels plus the rate) and `replaceSelection`.
- Commands show up in the command palette and can be given shortcuts.

## Honest limits

This is a large but young editor. It does not match long-established editors feature for feature.

**Missing today**
- Photo:
  - layer groups and smart objects
  - XCF/RAW files (PSD opens, 8-bit only, groups flattened)
  - Pathfinder boolean operations (union, minus front) and text on a path
  - 16-bit/CMYK colour
- Video:
  - multicam and nested sequences
  - proxies
  - rendering is limited by how fast the system's video decoder can seek
- Audio:
  - a multitrack view (use the video timeline for that)
  - spectral editing (the spectral view is display only)
  - VST plug-ins
- 3D:
  - sculpting, animation and rendering are out of scope (see `docs/`)
  - binary USD (`.usdc`), Alembic (`.abc`) and Blender's own `.blend` files cannot be read; export them from Blender as glTF, FBX or USD ASCII
  - skeletons, skinning and animation in imported files are left out (meshes come in their rest pose)

**Platform notes**
- Hardware H.264/AAC encoding depends on WebCodecs in the system webview, which works on Windows (WebView2) and macOS (WKWebView).
- Where WebCodecs is missing (WebKitGTK on many Linux systems), export uses the built-in intra-only H.264 encoder, which gives large files, and the audio is written as a WAV beside the video.

## Apps

The title bar lists apps the way Adobe's suite does; several share one engine and differ in tools and panels:

- **Photo**: layers, selections, retouching and painting.
- **Vector**: pen, direct selection, shapes and type on the same documents.
- **Develop**: a Develop panel with exposure, contrast, brightness, shadows, highlights, temperature, vibrance and saturation, each kept as a named adjustment layer so it stays editable, with Reset and Before/After; crop, healing and cloning stay at hand.
- **Video**: source monitor, project bin and the timeline first.
- **Motion**: effect controls, the graph editor and the effects browser first, on the same timeline.
- **Audio**, **3D**, **Design** and **Notes** as before.

**Design ▸ AI ▸ Design an App…** works like Google Stitch: one description becomes a set of screens side by side. The model plans the screens and one shared style (palette, font, corner radius, mood), placeholder frames appear at once in their places, and a visible "Cascade AI" cursor moves to each screen while it is designed, so every screen follows the same style.

## Photos to 3D

**3D ▸ AI ▸ Photos to 3D…** (or `cascade photos3d <photos or folder> --out model.glb`) turns photos taken while walking around an object into a coloured 3D model and a PLY point cloud. With COLMAP installed it runs COLMAP's full reconstruction (dense with a CUDA GPU); otherwise Cascade's own structure from motion matches oriented corner features between neighbouring photos, places the cameras along the sequence, triangulates the points seen in several photos and wraps them in a closed, coloured surface (`harness/src/photogrammetry.rs`). Take 20 to 60 sharp photos about 10 to 15 degrees apart, with the object filling most of the frame and some texture around it.
