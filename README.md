# MirCAD

MirCAD is a browser-based parametric CAD project. SVG Sketcher edits the 2D
sketch. Solidcore performs modelling and exports STEP in a Web Worker. Three.js
renders the result.

## Build and run

Initialize the SVG Sketcher submodule and install the locked dependencies.
The Rust WebAssembly target and wasm-bindgen CLI 0.2.105 are required.

```sh
git submodule update --init --recursive
npm ci
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.105 --locked
npm run build
python3 -m http.server 4173 --bind 127.0.0.1 --directory dist
```

Open [MirCAD](http://127.0.0.1:4173). The local HTTP server serves files only.
After **Available offline** appears, the app runs from the browser cache,
including both WASM modules and Sketcher assets. Open the same address to
return to the app.

## Model a part

- **New sketch** opens a blank XY sketch in the embedded editor.
- Draw a closed contour and select it under **Profile**. A nested loop can be
  included as a hole by selecting the surrounding area.
- Enter a depth and click **Extrude**. An existing extrusion rebuilds when the
  sketch or depth changes. If a profile reference becomes ambiguous, choose
  the intended profile again.
- **Save** creates an editable `.mircad` file. **Open** restores its sketch and
  extrusion. **Export STEP** exports the current solid as STEP AP242.

The example part shows a constrained hole. Double-click its Ø10 dimension in
**Sketch**, enter a new diameter, and return to **Model**. This milestone
supports one XY sketch and one extrusion.

The SVG Sketcher submodule is pinned. The build applies the embed hook and a
relative assets adjustment to a temporary copy of that revision.

## Checks

`cargo test --locked` checks extrusion and the original Solidcore modelling
probe. To run the probe in the browser, build with `sh scripts/build-probe.sh`
and serve the `web` directory instead of `dist`.
