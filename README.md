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

- **New Part** starts a blank document. **New Sketch** displays the XY, YZ
  and XZ origin planes at `(0, 0, 0)` on top of the scene and lets you click
  an origin plane or any supported planar body face to create a sketch and
  start drawing immediately.
- With a supported planar face already selected in **Select** mode, clicking
  **New Sketch** immediately creates a sketch on that face.
- Draw a closed contour, then use **Model** in the Sketcher header to return.
  Select **Extrude** and click a closed sketch profile or a planar body face
  in the 3D view. Drag the 3D arrow to adjust the signed distance, or drag the
  handle along the 2D semicircle to adjust the taper angle (with snapping at
  0°, ±15°, ±22.5°, ±30°, ±45°, ±60°, ±75°). Use **New Solid** to add a body,
  or choose a **Target Body** for **Join** or **Cut**. Each resulting body
  must remain a connected solid.
- In **Select**, click a body edge to replace the selection, Shift-click to add
  an edge, or use Cmd-click on macOS or Ctrl-click to toggle an edge. **Fillet**
  takes that selection. In the tool, click edges to toggle them and change
  its dimensions in millimetres to preview the rounded bodies before applying.
  **Radius Type** supports a constant radius, chord length, start and end
  radii for a single edge, or two asymmetric setbacks. **Flip** swaps the
  sides of asymmetric setbacks. **Tangent Chain** starts enabled and adds
  smooth continuations, highlighted along with the picked edges. Switch it
  off to use a variable radius on one edge of a longer tangent chain.
  Supported boundaries include arcs, circles, ellipses, elliptical arcs,
  and splines.
  If an edge reference cannot be resolved after a rebuild, the feature is
  **Blocked** until you select replacement edges.
- Select a body in the **Bodies** tree or the viewport to inspect it. In
  **Union**, choose the target and the body to merge into it. The target keeps
  its identity. The union must connect both bodies, and its operands can be
  edited from the feature tree.
- Use **Sketches** to select or open an editable sketch and **Features** to
  edit operations. Sketches appear on their planes in the 3D view. The eye
  buttons control the visibility of individual sketches and bodies or their
  entire groups. Selection in either list highlights the item in 3D.
- Changing a sketch or earlier feature rebuilds the operations in order.
  Sketches can attach to extrusion caps or planar sides with a unique source
  edge. If the support disappears or splits ambiguously, MirCAD displays the
  last completed stage. Select a replacement face for the sketch.
- In **Model**, use **Undo** and **Redo** to step through changes. Changes
  made in **Sketch** are recorded as one step when you return to **Model**.
- Pause an operation from its **Features** row to suppress it. Dependent
  operations with unavailable inputs are marked **Blocked** while independent
  operations rebuild. Use the same control to enable a suppressed operation.
- **Save** writes the editable feature history and suppression states to a
  `.mircad` file. **Open** also accepts versions 1–3. **Export STEP**
  writes all current bodies as separately named solids in one STEP AP242 file.

### Projected edges in a face sketch

MirCAD inserts the entire supporting boundary automatically, including inner
loops. Projected edges are fixed and participate in closed profiles.
Drawing and point dragging snap to projected curves and vertices and create
the corresponding sketch constraints.
Constraint tools can also use a projected vertex or edge as a fixed reference.
The sketch stores these constraints and resolves the references against the
supporting face when the project is opened or rebuilt.

Each sketch can drive one extrusion. The example includes an editable,
constrained hole.

The Model workspace uses styles, icons, and themes from the pinned SVG Sketcher
submodule. The embedded editor starts through SVG Sketcher’s `startSketcher`
API. To test another compatible committed revision, set `SVG_SKETCHER_SOURCE`
to its checkout before running `npm run build`.

## Checks

`cargo test --locked` checks extrusion and the original Solidcore modelling
probe. To run the probe in the browser, build with `sh scripts/build-probe.sh`
and serve the `web` directory instead of `dist`.
