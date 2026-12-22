# MirCAD

MirCAD is a browser-based parametric 3D CAD editor for designing solid parts and preparing them for 3D printing. Start with a constrained sketch, a solid primitive, or an imported STEP model. Sketch solving and solid modeling run locally in your browser, and changes to parameters or earlier features rebuild the geometry that depends on them.

## Live Demo

[Open MirCAD online](https://damir3.github.io/MirCAD/).

## Features

- **Sketches and parameters.** Draw and dimension profiles with lines, arcs, circles, and splines in the embedded SVG Sketcher. Text in a sketch works as a profile too, so you can extrude or emboss lettering. Sketch on an origin plane, a construction plane, or a supported planar face. Projected face boundaries, including holes, can serve as snap points and constraints. Use Project to bring in other edges, vertices, and curves or points of other sketches: they stay fixed in the sketch and follow the model. Use named parameters and expressions such as `width / 2` in sketch dimensions and 3D feature settings.
- **Solid modeling.** Extrude profiles in one or both directions with optional taper, revolve them around an axis, loft between sections, or sweep along a path. Create boxes, cylinders, cones, spheres, tori, coils, and solid or hollow pipes.
- **Holes and threads.** Place blind or through holes on faces or from sketch points. Add counterbores or countersinks, and create modeled or cosmetic internal and external threads. Choose modeled threads when the thread profile needs to be part of an STL or 3MF export.
- **Body and face editing.** Apply fillets, chamfers, Pull, Draft, and Shell. Join, cut, or intersect bodies with Combine, or split a body using a plane, a face, or sketch curves. Move, rotate, copy, scale, and remove geometry. Align bodies by snapping a face center, an axis, or a point on an edge onto another snap, with flip, angle, and offset; the bodies follow when the target changes.
- **Emboss.** Raise sketch profiles or text from a face, or sink them into it. The profile wraps around flat, cylindrical, and conical faces without stretching, and Tangent Chain carries it across rounded edges onto the faces that continue smoothly. Set the depth, position, and angle in the panel or by dragging the handles in the model.
- **Cell grids.** Cut or raise a grid of hexagons, squares, circles, triangles, polygons, Voronoi cells, or your own sketched cell across a sketch profile or a planar face. Holes in the profile or face become keep-out zones. Choose how cells meet the edges: whole cells only, clipped freely, or snapped to a solid rim. Set cell size, web, margin, rotation, and corner radius, reseed Voronoi layouts, leave individual cells out, or start from presets such as vent grilles and honeycombs.
- **Patterns and symmetry.** Pattern or mirror bodies, faces, features, and construction geometry. Rectangular, circular, and path patterns support suppression of individual instances. Mirrors of solids follow edits to their construction plane. Copies of construction geometry are independent.
- **Construction and feature history.** Create reference planes, axes, and points. Planes can be tangent to a round face, perpendicular to a face, or placed along a path. Edit and suppress features, roll the timeline back to inspect or insert operations at an earlier stage, play back the history, and undo or redo changes.
- **Inspection.** Measure lengths, distances, angles, radii, areas, volumes, and masses, and see a body's center of mass. Use Section Analysis to inspect the interior with adjustable section planes and hatching. Check a part's bodies, or an assembly's components, for interference, and list them in a bill of materials with volumes and masses.
- **3D workspace.** Navigate with the view cube, switch between perspective and orthographic views, and use the model tree to control visibility. Assign appearances to individual bodies and toggle the grid and ambient occlusion.

## File formats

| Format | What MirCAD supports |
| --- | --- |
| `.mircad` | Open and save an editable project with sketches, parameters, imported geometry, feature history, and the current view. |
| STEP | Open `.step` or `.stp` files as editable solid base bodies, or **Import** one to add its bodies to the open part as a single STEP Import feature. Supported assembly placements are preserved as separate bodies. Export the current solids as STEP AP242. |
| STL | Export the current solids in one binary STL file using millimeter coordinates. |
| 3MF | Export the current solids as separate named objects at their modeled positions, with millimeters declared in the file. |
| SVG | Import and export 2D geometry in the embedded sketch editor. |

To prepare an existing part for a slicer, choose **Open** and select its STEP file. Make your edits, save a `.mircad` project so you can return to it later, then choose **STL** or **3MF** from the **Export** menu. The saved project includes the imported bodies and opens without the original STEP file.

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

The TypeScript frontend uses Three.js for the 3D viewport. The SolidCore geometry kernel runs in a Web Worker as Rust/WebAssembly and handles solid modeling, STEP exchange, and tessellation for STL and 3MF export. The 2D workspace embeds [SVG Sketcher](https://github.com/damir3/SVGSketcher) from the pinned Git submodule.

- `npm run typecheck` checks the frontend TypeScript.
- `npm test` runs the frontend and WebAssembly integration tests. Run `npm run build` first to generate the WebAssembly files used by the tests.
- `cargo test --locked` runs the Rust modeling tests.
- `npm run build:kernel` builds the 3D kernel and standalone probe. Serve `web/` to run the probe in a browser.

To build with another compatible SVG Sketcher revision, set `SVG_SKETCHER_SOURCE` to a checkout of that revision before running `npm run build`.

## License

MirCAD is licensed under the [Apache License 2.0](./LICENSE).
