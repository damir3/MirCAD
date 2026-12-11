# MirCAD

MirCAD is a browser-based parametric 3D CAD editor for designing solid parts. Start with a dimensioned 2D sketch or a solid primitive, then build up the part with editable modeling operations. Change a dimension or an earlier feature and MirCAD rebuilds the geometry that depends on it. The model runs locally in your browser and can be exported as STEP.

## Live Demo

[Open MirCAD online](https://damir3.github.io/MirCAD/).

## Features

- **Constrained sketching.** Draw and dimension profiles in the embedded SVG Sketcher on an origin plane, a construction plane, or a supported planar face. Sketches on faces project the face boundaries, including holes, so you can snap to existing geometry and use it in constraints and profiles.
- **Shared parameters.** Define named values such as `width` and `wall`, then use expressions such as `width / 2` to drive both sketch dimensions and 3D feature settings. Change a parameter once to update the geometry that uses it.
- **Solid modeling.** Extrude one or more profiles with one-sided, two-sided, or symmetric distances and taper. Revolve a profile around an axis, loft between sections, or sweep along a path. Create boxes, cylinders, cones, spheres, tori, coils, and solid or hollow pipes.
- **Body and face editing.** Round edges with fillets, bevel them with chamfers, pull faces, add draft, and hollow bodies with Shell. Combine bodies by joining, cutting, or intersecting them. Move, rotate, copy, or remove bodies, and use viewport handles to preview changes in supported tools.
- **Construction and feature history.** Create reference planes, axes, and points for sketches and modeling operations. Inspect, edit, suppress, or play back sketches, construction geometry, and features in the bottom construction history timeline, roll the marker back to inspect or insert into an earlier stage, and undo or redo edits.
- **3D workspace.** Navigate with the view cube, switch between perspective and orthographic projections, and control sketch and body visibility in the model tree. Assign materials to individual bodies and toggle the grid and ambient occlusion.
- **Project files and STEP exchange.** Use Open to load a `.step` or `.stp` file. Closed solids become editable base bodies in the timeline, with supported assembly placements preserved as separate bodies. Save to `.mircad` to keep the imported geometry, sketches, parameters, and later operations together. Export the current bodies as named solids in a single STEP AP242 file.

## Try it locally

Install Node.js with npm and Rust with `rustup`. From the repository root, initialize the sketch editor submodule and start Vite.

```sh
git submodule update --init --recursive
npm ci
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.105 --locked
npm run dev
```

Open [MirCAD on localhost](http://127.0.0.1:5174). To make a part, choose **New Sketch**, select a plane, and draw a closed profile. Click **Finish Sketch**, then choose **Extrude** and select the profile in the 3D view.

Vite serves the 3D app and its embedded sketch editor from source. It applies CSS updates, reloads the page for TypeScript and HTML changes, and rebuilds the corresponding WebAssembly module after Rust changes. In browser DevTools, use **Sources** to set breakpoints in the original TypeScript, including `frontend/src/modelWorker.ts` under the modeling worker. The development server runs without the offline service worker.

To test the production build and its offline cache, serve `dist/` on a separate port with Python 3.

```sh
npm run build
python3 -m http.server 4173 --bind 127.0.0.1 --directory dist
```

When **Available offline** appears, the browser has cached the app, the sketch editor, and both WebAssembly modules. You can reopen MirCAD at the same address while offline.

## Development

The TypeScript frontend uses Three.js for the 3D viewport. The Solidcore geometry kernel runs in a Web Worker as Rust/WebAssembly and handles solid modeling and STEP export. The 2D workspace embeds [SVG Sketcher](https://github.com/damir3/SVGSketcher) from the pinned Git submodule.

- `npm run typecheck` checks the frontend TypeScript.
- `cargo test --locked` runs the Rust modeling tests.
- `npm run build:kernel` builds the 3D kernel and standalone probe. Serve `web/` to run the probe in a browser.

To build with another compatible SVG Sketcher revision, set `SVG_SKETCHER_SOURCE` to a checkout of that revision before running `npm run build`.

## License

MirCAD is licensed under the [Apache License 2.0](./LICENSE).
