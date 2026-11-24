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

- **New Part** starts a blank document. **New Sketch** previews XY, XZ or YZ
  with a signed offset in millimetres. Positive offsets move toward +Z, +Y
  and +X respectively. Click **Create Sketch** to start drawing. Adjust the
  plane or offset later in the sketch inspector to rebuild dependent features.
- With a supported planar face selected, **New Sketch** starts a sketch on
  that face. You can also click **New Sketch on Face** in the inspector.
- Draw a closed contour, then use **Model** in the Sketcher header to return.
  Select **Extrude** to choose a profile and depth in the right-hand inspector.
  Use **New Solid** to add a body, or choose a **Target Body** for **Join** or
  **Cut**. A cut goes into the supporting face by default. **Reverse Direction**
  flips the extrusion. Each resulting body must remain a connected solid.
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
  last completed stage. Select a replacement face for the sketch or use XY.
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
loops. Projected edges are fixed and start as **Solid**, so they participate in
closed profiles. In the **Projected Edges** panel, change an edge to
**Construction** to exclude it from profiles. Hover over its row to identify it
on the canvas. **Fit Projection** frames both the sketch and the boundary.
Drawing and point dragging snap to projected curves and vertices, including
Construction edges, and create the corresponding sketch constraints.
Constraint tools can also use a projected vertex or edge as a fixed reference.
The sketch stores these constraints and resolves the references against the
supporting face when the project is opened or rebuilt.

Edge types are stored with the sketch. If a Construction edge is no longer
present after a rebuild, change the missing edge’s type to Solid to clear its
old setting. The label **Polyline** identifies a curve represented by sampled
line segments when an exact sketch curve cannot be recovered.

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
