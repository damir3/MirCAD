# MirCAD

MirCAD is a browser-based parametric 3D CAD editor for designing solid parts, assembling them with moving joints, and preparing them for 3D printing. Start with a constrained sketch, a solid primitive, or an imported STEP model. Sketch solving and solid modeling run locally in your browser, and changes to parameters or earlier features rebuild the geometry that depends on them.

## Live Demo

[Open MirCAD online](https://damir3.github.io/MirCAD/).

## Features

### Part modeling

- **Sketches and parameters.** Draw and dimension profiles with lines, arcs, circles, and splines in the embedded SVG Sketcher. Text in a sketch works as a profile too, so you can extrude or emboss lettering. In browsers that support it, text can also use the fonts installed on your computer once you allow access. Sketch on an origin plane, a construction plane, or a supported planar face. Projected face boundaries, including holes, can serve as snap points and constraints. Use Project to bring in other edges, vertices, and curves or points of other sketches: they stay fixed in the sketch and follow the model. Use named parameters and expressions such as `width / 2` in sketch dimensions and 3D feature settings.
- **Solid modeling.** Extrude profiles in one or both directions with optional taper, revolve them around an axis, loft between sections, or sweep along a path. Create boxes, cylinders, cones, spheres, tori, coils, and solid or hollow pipes.
- **Gears.** Generate involute spur, helical, herringbone, internal, and bevel gears, racks, worms, and worm wheels. Size teeth by module or diametral pitch, and start from ISO 53, AGMA, or 3D printing tooth proportions. Mesh a gear with an existing one to match its teeth and position, or enter a ratio. Make timing belt pulleys for GT2, HTD, T, and inch (MXL to XXH) belts: the belt and the tooth count set the diameter, flanges are optional, and backlash leaves room for 3D printing. Put a closed belt on a pulley: its tooth count sets the distance to the second pulley, which takes its place and teeth from the belt. A belt with negative backlash cuts a slot that holds the belt. Bores can be round, keyed, or D-shaped.
- **Holes and threads.** Place blind or through holes on faces or from sketch points, with metric clearance and tap sizes. Add counterbores or countersinks. Create modeled or cosmetic internal and external threads from the ISO metric, Unified, BSP, NPT, trapezoidal, ACME, buttress, and knuckle series. Make multi-start lead screws, ball screws, and the raised threads of PET, plastic, and glass bottles and their caps. Choose modeled threads when the thread profile needs to be part of an STL or 3MF export.
- **Body and face editing.** Apply fillets, chamfers, Pull, Draft, and Shell. Join, cut, or intersect bodies with Combine, or split a body using a plane, a face, or sketch curves. Move, rotate, copy, scale, and remove geometry. Align bodies by snapping a face center, an axis, or a point on an edge onto another snap, with flip, angle, and offset; the bodies follow when the target changes.
- **Emboss.** Raise sketch profiles or text from a face, or sink them into it. The profile wraps around flat, cylindrical, and conical faces without stretching, and Tangent Chain carries it across rounded edges onto the faces that continue smoothly. Set the depth, position, and angle in the panel or by dragging the handles in the model.
- **Cell grids.** Cut or raise a grid of hexagons, squares, circles, triangles, polygons, Voronoi cells, or your own sketched cell across a sketch profile or a planar face. Holes in the profile or face become keep-out zones. Choose how cells meet the edges: whole cells only, clipped freely, or snapped to a solid rim. Set cell size, web, margin, rotation, and corner radius, reseed Voronoi layouts, leave individual cells out, or start from presets such as vent grilles and honeycombs.
- **Patterns and symmetry.** Pattern or mirror bodies, faces, features, and construction geometry. Rectangular, circular, and path patterns support suppression of individual instances. Mirrors of solids follow edits to their construction plane. Copies of construction geometry are independent.
- **Construction and feature history.** Create reference planes, axes, and points. Planes can be offset, angled, midway between two planes, through edges or points, tangent to a round face, perpendicular to a face, or placed along a path. Edit and suppress features, roll the timeline back to inspect or insert operations at an earlier stage, play back the history, and undo or redo changes.

### Modeling after a mesh

Import an STL or 3MF file as a reference and build an exact, editable part after it. A reference belongs to the part but is not a body: it stays out of the timeline and the exported model.

- **Importing.** MirCAD asks for the units and the up direction of an STL file, and offers to simplify a very large mesh. Move, turn, and scale the reference, or use Place to put one of its faces on an origin plane. Each reference has its own opacity.
- **Recognized geometry.** MirCAD finds the planes, cylinders, cones, and spheres that the triangles stand for. Snap and measure to them, sketch on their flat faces, and put construction planes, axes, and points on them, which follow when the reference moves.
- **Sections in sketches.** Section shows what the sketch plane cuts out of the mesh as lines, circles, arcs, and splines. Click the curves or whole outlines that the sketch should take.
- **Comparison.** Compare with Reference colors the bodies or the mesh by how far they are from each other.
- **Convert to Body.** Turn a closed mesh into a solid, and go on with it as with any other body. MirCAD makes exact flat and round faces where it recognizes the whole shape. Otherwise the solid has a flat face for each facet, and later operations on it can be slow: MirCAD tells you which one you get first.
- **3D scans.** MirCAD measures the noise of a scan and fits surfaces and section curves through it. Set the tolerance of a reference yourself if you need to.

### Surface modeling

Switch the workspace selector to **Surface** to work with surfaces in the same part. Both workspaces share its sketches, parameters, bodies, and feature history.

- **Creating surfaces.** Extrude, revolve, loft, or sweep open or closed sketch curves into surfaces. Patch closes a loop of edges and curves. Where it meets another surface, it can touch it, run on tangent to it, or keep its curvature. Ruled builds a strip along edges, and Offset copies faces at a distance.
- **Editing surfaces.** Trim surfaces with other bodies, planes, faces, or sketch curves, and click the pieces to remove. Extend open edges, bring back trimmed holes and outlines with Untrim, and flip a surface with Reverse Normal. Fillets, chamfers, splits, moves, mirrors, and patterns work on surfaces too.
- **Turning surfaces into solids.** Stitch joins surfaces along their edges, and a closed result becomes a solid. Unstitch takes a body apart again. Thicken gives surfaces a wall, and Boundary Fill makes solids of the spaces that surfaces, solids, and planes enclose.
- **Surface Analysis.** Check how smooth faces are, on surfaces and solids. Zebra stripes show breaks and kinks, a color map shows curvature, and the continuity report grades each seam as a gap, G0, G1, or G2 by your tolerances.

### Assemblies

- **Parts and components.** Keep several parts in one document and switch between them in the header. In the **Assembly** workspace, place parts as components, then move, align, ground, suppress, or isolate them. Editing a part updates every component that uses it. Copy or move bodies into new parts, replace a component's part, or insert parts and whole assemblies from another file.
- **Joints and motion.** Connect components with rigid, revolute, slider, cylindrical, pin-slot, planar, and ball joints, or hold them together in rigid groups. Drag components to move them within their joints, and a mechanism follows the point you hold; hold Alt to move one joint only. Set limits and rest positions, and animate a joint. Motion links make one joint drive another by a ratio, as in a gear train or a rack and pinion.
- **Exploded views.** Separate components automatically or in your own steps, then play the steps or scrub through them. The assembled positions stay unchanged.

### Inspection and workspace

- **Inspection.** Measure lengths, distances, angles, radii, areas, volumes, and masses, and see a body's center of mass. Use Section Analysis to inspect the interior with adjustable section planes and hatching. Check a part's bodies, or an assembly's components, for interference. List them in a bill of materials with volumes and masses, and download it as CSV.
- **Materials.** Assign plastics, metals, wood, stone, and other materials from the library, or create your own with a color, finish, texture, and density. Densities provide the masses in Measure and the bill of materials. Materials are shared by all parts in the document.
- **3D workspace.** Navigate with the view cube and switch between perspective and orthographic views. Use the browser tree to select, rename, hide, and group items. Toggle the grid and ambient occlusion.

## File formats

| Format | What MirCAD supports |
| --- | --- |
| `.mircad` | Open and save an editable project with its parts, assembly, sketches, parameters, materials, imported geometry, feature history, and views. In the Assembly workspace, **Import** adds another project's parts and assembly to the open one. |
| STEP | Open `.step` or `.stp` files as editable solid base bodies, or **Import** one to add its bodies to the open part as a single STEP Import feature. In the Assembly workspace, **Import** inserts the file's parts as components. A file that places parts as an assembly opens in the Assembly workspace with parts and components. Nested subassemblies are flattened to one level. Export the current solids as STEP AP242; an assembly keeps its parts, components, and body colors. |
| STL | Open or **Import** a mesh as a reference to build a part after. STL files do not say their units, so MirCAD asks for them. Export the current solids, or the assembly as positioned, in one binary STL file using millimeter coordinates. |
| 3MF | Open or **Import** the meshes of a file as references to build a part after, in the units that the file declares. Export the current solids as separate named objects at their modeled positions, with millimeters declared in the file. Export an assembly as assembled, or as a print plate with every copy of each part laid out on the bed. |
| SVG | Import and export 2D geometry in the embedded sketch editor. |

Surfaces are saved in `.mircad` and STEP files, and open shells in a STEP file open as surfaces. STL and 3MF contain solids only, so MirCAD leaves surfaces out and tells you. Stitch or thicken them first to print them.

To prepare an existing part for a slicer, choose **Open** and select its STEP file. Make your edits, save a `.mircad` project so you can return to it later, then choose **File > Export Model…** and select **STL** or **3MF**. The saved project includes the imported bodies and opens without the original STEP file.

## Try it locally

Install Node.js with npm and Rust with `rustup`. From the repository root, initialize the sketch editor submodule and start Vite.

```sh
git submodule update --init --recursive
npm ci
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.105 --locked
npm run dev
```

Open [MirCAD on localhost](http://127.0.0.1:5174). To make a part, choose **New Sketch**, select a plane, and draw a closed profile. Click **Finish Sketch**, then choose **Extrude** and select the profile in the 3D view. To build an assembly, switch the workspace selector in the header from **Model** to **Assembly**.

For ready-made assemblies, open the `.mircad` files in [`tests/assets`](./tests/assets): a hinged box, a gear train, a row of robot arms, a four-bar linkage, and an excavator with hydraulic linkages.

For surfaces, [`tests/assets`](./tests/assets) has a vase (revolved, patched, stitched, and thickened), a computer mouse filled between its walls and crown, and a panel with one hole patched three ways to compare in Surface Analysis.

Vite serves the 3D app and its embedded sketch editor from source. It applies CSS updates, reloads the page for TypeScript and HTML changes, and rebuilds the corresponding WebAssembly module after Rust changes. In browser DevTools, use **Sources** to set breakpoints in the original TypeScript, including `frontend/src/modelWorker.ts` under the modeling worker. The development server runs without the offline service worker.

To test the production build and its offline cache, serve `dist/` on a separate port with Python 3.

```sh
npm run build
python3 -m http.server 4173 --bind 127.0.0.1 --directory dist
```

On the first visit, the service worker caches the app, the sketch editor, and both WebAssembly modules in the background. Once browser DevTools show it as activated, you can reopen MirCAD at the same address while offline.

## Connect an AI agent

An MCP client on the same computer, such as Claude Code, can work with the document open in MirCAD. It can read the document, build and change its parts, and put them together in an assembly:

- `get_status` reports the open document and the state of the last build.
- `get_document` describes the parameters, the timeline and bodies of a part, its references, and the assembly with its exploded view. It can also list the bill of materials.
- `find_geometry` finds faces and edges by type, direction, radius, operation, or nearness to a point.
- `read_reference` finds the planes, cylinders, cones, and spheres of an imported mesh with their sizes, and gives its section by a plane as lines, circles, arcs, and splines.
- `measure` gives exact sizes, distances, angles, volume, mass, and center of mass.
- `screenshot` returns a picture of the 3D view, from any side, of some bodies or components only, with or without references, close to a face, an edge, or a point, or cut open. If the agent asks for it, MirCAD opens the Model or Assembly workspace first.
- `check` finds bodies or components that share material or touch, and tells where. It can try the assembly with its joints in other positions, without changing the document. It also shows how smoothly faces meet along their edges.
- `try_motion` takes joints through a range of values, without changing the document. It tells whether the mechanism can follow, how far each joint goes, and where chosen points move, and it can compare the motion with formulas.
- `describe_operations` explains to the agent how to draw sketches, which operations it can add, and how joints work, with examples.
- `edit_part` draws sketches with constraints and dimensions, and adds any solid or surface operation of MirCAD, and construction geometry, also on a mesh. A sketch can take curves from the section of a mesh. It puts references in place, changes parameters, sketches, materials, and the settings of operations, moves the timeline marker, and suppresses, renames, or deletes items. One edit can build a whole part. If the part is not the active one, MirCAD opens it first.
- `edit_document` adds, copies, renames, and deletes parts, and opens one for `edit_part`.
- `edit_assembly` places parts as components and joins them, sets limits and values of joints, adds motion links and rigid groups, and makes the steps of the exploded view.
- `undo_redo` takes the agent's own changes back, or makes them again.
- `new_document` starts an empty document.
- `open_file` opens a MirCAD or STEP file, adds a STEP file's bodies to the part, inserts a file into the assembly, or adds an STL or 3MF file as a reference.
- `save_copy` writes the document to a `.mircad` file.
- `export_model` writes a part or the assembly to STEP, STL, or 3MF.

MirCAD first builds a copy of the part with all the changes of an edit. If one cannot be made, or an operation that worked would fail, nothing changes. An edit of the assembly is refused if a joint does not close. Otherwise the edit is one step of Undo. The agent cannot change anything while you have a sketch, a tool, or a dialog open.

You need Node.js 20 or later.

```sh
cd mcp
npm ci
npm run build
```

Claude Code reads [`.mcp.json`](./.mcp.json) when you start it in the repository, and asks before it uses the server. In another client, add a server that runs `node` with the full path of `mcp/dist/mircad-mcp.mjs`.

Start MirCAD with `npm run dev` and ask the agent for the MirCAD status. It gives you a link to open, or a code for **File > Connect Agent…** in a tab that is already open. MirCAD asks before it connects. **Agent** in the header shows the connection. Its menu lists the agent's latest changes and ends the connection. Add `--app <url>` to the server's arguments if MirCAD runs at another address.

The server accepts connections only from this computer, only from MirCAD's own addresses, and only with the token in the link. It keeps the port and the token in `~/.mircad/mcp.json`.

The agent opens and writes files only in the folder the server was started in. With `.mcp.json` that is the repository. To allow other folders instead, add `--root <folder>` to the server's arguments, once for each. A server started in your home folder or above it may use no files until you add one. The agent replaces a file only if it asks for that explicitly. If your document has unsaved changes, MirCAD asks you before the agent opens another one or starts a new one.

### Work without a browser

With `--headless`, the server keeps the document itself, and no MirCAD tab is needed. Name a `.mircad` or STEP file to start with, or none for an empty document:

```sh
node mcp/dist/mircad-mcp.mjs --headless part.mircad --root models
```

The agent has the same tools, except `screenshot`. It can rebuild a part from an STL or 3MF file here too. Only `save_copy` keeps its work: what is in no file is lost when the server stops. The server may read the file you name even if it is not in a `--root` folder. In a sketch, texts can use only the fonts that come with MirCAD: Arial, Times New Roman, and Courier New.

This mode uses the WebAssembly modules of MirCAD, so run `npm run build` in the repository before you build the server.

## Development

The TypeScript frontend uses Three.js for the 3D viewport. The SolidCore geometry kernel runs in a Web Worker as Rust/WebAssembly and handles solid modeling, measurement, interference checks, STEP exchange, and tessellation for STL and 3MF export. The 2D workspace embeds [SVG Sketcher](https://github.com/damir3/SVGSketcher) from the pinned Git submodule.

- `npm run typecheck` checks the frontend TypeScript.
- `npm test` runs the frontend and WebAssembly integration tests. Run `npm run build` first to generate the WebAssembly files used by the tests.
- `npm test` in `mcp/` builds and tests the MCP server.
- `cargo test --locked` runs the Rust modeling tests.
- `npm run build:kernel` builds the 3D kernel and standalone probe. Serve `web/` to run the probe in a browser.

To build with another compatible SVG Sketcher revision, set `SVG_SKETCHER_SOURCE` to a checkout of that revision before running `npm run build`.

## License

MirCAD is licensed under the [Apache License 2.0](./LICENSE).
