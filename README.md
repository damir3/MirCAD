# MirCAD

MirCAD is a browser-based parametric 3D CAD editor for designing solid parts. Start with a dimensioned 2D sketch or a solid primitive, then build up the part with editable modeling operations. Change a dimension or an earlier feature and MirCAD rebuilds the geometry that depends on it. The model runs locally in your browser and can be exported as STEP.

## Live Demo

[Open MirCAD online](https://damir3.github.io/MirCAD/) and click **Load Example** to explore a model with an editable sketch.

## Features

- **Constrained sketching.** Draw and dimension profiles in the embedded SVG Sketcher on an origin plane, a construction plane, or a supported planar face. Sketches on faces project the face boundaries, including holes, so you can snap to existing geometry and use it in constraints and profiles.
- **Shared parameters.** Define named values such as `width` and `wall`, then use expressions such as `width / 2` to drive both sketch dimensions and 3D feature settings. Change a parameter once to update the geometry that uses it.
- **Solid modeling.** Extrude one or more profiles with one-sided, two-sided, or symmetric distances and taper. Revolve a profile around an axis, loft between sections, or sweep along a path. Create boxes, cylinders, cones, spheres, tori, coils, and solid or hollow pipes.
- **Body and face editing.** Round edges with fillets, bevel them with chamfers, pull faces, add draft, and hollow bodies with Shell. Combine bodies by joining, cutting, or intersecting them. Move, rotate, copy, or remove bodies, and use viewport handles to preview changes in supported tools.
- **Construction and feature history.** Create reference planes, axes, and points for sketches and modeling operations. Edit or suppress features in the model tree, roll the timeline back to inspect an earlier stage, and undo or redo edits.
- **3D workspace.** Navigate with the view cube, switch between perspective and orthographic projections, and control sketch and body visibility in the model tree. Assign materials to individual bodies and toggle the grid and ambient occlusion.
- **Project files and STEP export.** Save sketches, parameters, the feature history, and the current view in a `.mircad` file that you can reopen and edit. Export the current bodies as named solids in a single STEP AP242 file.

## Try it locally

Install Node.js with npm, Rust with `rustup`, and Python 3. From the repository root, initialize the sketch editor submodule and build the app.

```sh
git submodule update --init --recursive
npm ci
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.105 --locked
npm run build
python3 -m http.server 4173 --bind 127.0.0.1 --directory dist
```

Open [MirCAD on localhost](http://127.0.0.1:4173) and click **Load Example** to explore a model with an editable sketch. To make your own part, choose **New Sketch**, select a plane, and draw a closed profile. Click **Finish Sketch**, then choose **Extrude** and select the profile in the 3D view.

When **Available offline** appears, the browser has cached the app, the sketch editor, and both WebAssembly modules. You can reopen MirCAD at the same address while offline.

## Development

The TypeScript frontend uses Three.js for the 3D viewport. The Solidcore geometry kernel runs in a Web Worker as Rust/WebAssembly and handles solid modeling and STEP export. The 2D workspace embeds [SVG Sketcher](https://github.com/damir3/SVGSketcher) from the pinned Git submodule.

- `npm run typecheck` checks the frontend TypeScript.
- `cargo test --locked` runs the Rust modeling tests.
- `sh scripts/build-probe.sh` builds the standalone kernel probe. Serve `web/` to run it in a browser.

To build with another compatible SVG Sketcher revision, set `SVG_SKETCHER_SOURCE` to a checkout of that revision before running `npm run build`.

## License

MirCAD is licensed under the [Apache License 2.0](./LICENSE).
