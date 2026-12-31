# Features and file formats

What MirCAD can do, workspace by workspace. For a short overview, see the [README](../README.md#features).

## Part modeling

- **Sketches and parameters.** Draw and dimension profiles with lines, arcs, circles, and splines in the embedded SVG Sketcher. Text in a sketch works as a profile too, so you can extrude or emboss lettering. In browsers that support it, text can also use the fonts installed on your computer once you allow access. Sketch on an origin plane, a construction plane, or a supported planar face. Projected face boundaries, including holes, can serve as snap points and constraints. Use Project to bring in other edges, vertices, and curves or points of other sketches: they stay fixed in the sketch and follow the model. Use named parameters and expressions such as `width / 2` in sketch dimensions and 3D feature settings.
- **Solid modeling.** Extrude profiles in one or both directions with optional taper, revolve them around an axis, loft between sections, or sweep along a path. Create boxes, cylinders, cones, spheres, tori, coils, and solid or hollow pipes.
- **Gears.** Generate involute spur, helical, herringbone, internal, and bevel gears, racks, worms, and worm wheels. Size teeth by module or diametral pitch, and start from ISO 53, AGMA, or 3D printing tooth proportions. Mesh a gear with an existing one to match its teeth and position, or enter a ratio. Make timing belt pulleys for GT2, HTD, T, and inch (MXL to XXH) belts: the belt and the tooth count set the diameter, flanges are optional, and backlash leaves room for 3D printing. Put a closed belt on a pulley: its tooth count sets the distance to the second pulley, which takes its place and teeth from the belt. A belt with negative backlash cuts a slot that holds the belt. Bores can be round, keyed, or D-shaped.
- **Holes and threads.** Place blind or through holes on faces or from sketch points, with metric clearance and tap sizes. Add counterbores or countersinks. Create modeled or cosmetic internal and external threads from the ISO metric, Unified, BSP, NPT, trapezoidal, ACME, buttress, and knuckle series. Make multi-start lead screws, ball screws, and the raised threads of PET, plastic, and glass bottles and their caps. Choose modeled threads when the thread profile needs to be part of an STL or 3MF export.
- **Body and face editing.** Apply fillets, chamfers, Pull, Draft, and Shell. Join, cut, or intersect bodies with Combine, or split a body using a plane, a face, or sketch curves. Move, rotate, copy, scale, and remove geometry. Align bodies by snapping a face center, an axis, or a point on an edge onto another snap, with flip, angle, and offset; the bodies follow when the target changes.
- **Emboss.** Raise sketch profiles or text from a face, or sink them into it. The profile wraps around flat, cylindrical, and conical faces without stretching, and Tangent Chain carries it across rounded edges onto the faces that continue smoothly. Set the depth, position, and angle in the panel or by dragging the handles in the model.
- **Cell grids.** Cut or raise a grid of hexagons, squares, circles, triangles, polygons, Voronoi cells, or your own sketched cell across a sketch profile or a planar face. Holes in the profile or face become keep-out zones. Choose how cells meet the edges: whole cells only, clipped freely, or snapped to a solid rim. Set cell size, web, margin, rotation, and corner radius, reseed Voronoi layouts, leave individual cells out, or start from presets such as vent grilles and honeycombs.
- **Patterns and symmetry.** Pattern or mirror bodies, faces, features, and construction geometry. Rectangular, circular, and path patterns support suppression of individual instances. Mirrors of solids follow edits to their construction plane. Copies of construction geometry are independent.
- **Construction and feature history.** Create reference planes, axes, points, and splines. Planes can be offset, angled, midway between two planes, through edges or points, tangent to a round face, perpendicular to a face, or placed along a path. Fit point splines run through points in space, points on the model, and construction points, and their tangents can follow edges and faces. Coordinates, offsets, and angles of construction geometry take numbers or expressions with parameters. Use them as paths for pipes, sweeps, and patterns, such as cables and hoses. Edit and suppress features, roll the timeline back to inspect or insert operations at an earlier stage, play back the history, and undo or redo changes.

## Modeling after a mesh

Import an STL or 3MF file as a reference and build an exact, editable part after it. A reference belongs to the part but is not a body: it stays out of the timeline and the exported model.

- **Importing.** MirCAD asks for the units and the up direction of an STL file, and offers to simplify a very large mesh. Move, turn, and scale the reference, or use Place to put one of its faces on an origin plane. Each reference has its own opacity.
- **Recognized geometry.** MirCAD finds the planes, cylinders, cones, and spheres that the triangles stand for. Snap and measure to them, sketch on their flat faces, and put construction planes, axes, and points on them, which follow when the reference moves.
- **Sections in sketches.** Section shows what the sketch plane cuts out of the mesh as lines, circles, arcs, and splines. Click the curves or whole outlines that the sketch should take.
- **Comparison.** Compare with Reference colors the bodies or the mesh by how far they are from each other.
- **Convert to Body.** Turn a closed mesh into a solid, and go on with it as with any other body. MirCAD makes exact flat and round faces where it recognizes the whole shape. Otherwise the solid has a flat face for each facet, and later operations on it can be slow: MirCAD tells you which one you get first.
- **3D scans.** MirCAD measures the noise of a scan and fits surfaces and section curves through it. Set the tolerance of a reference yourself if you need to.

## Surface modeling

Switch the workspace selector to **Surface** to work with surfaces in the same part. Both workspaces share its sketches, parameters, bodies, and feature history.

- **Creating surfaces.** Extrude, revolve, loft, or sweep open or closed sketch curves into surfaces. Patch closes a loop of edges and curves. Where it meets another surface, it can touch it, run on tangent to it, or keep its curvature. Ruled builds a strip along edges, and Offset copies faces at a distance.
- **Editing surfaces.** Trim surfaces with other bodies, planes, faces, or sketch curves, and click the pieces to remove. Extend open edges, bring back trimmed holes and outlines with Untrim, and flip a surface with Reverse Normal. Fillets, chamfers, splits, moves, mirrors, and patterns work on surfaces too.
- **Turning surfaces into solids.** Stitch joins surfaces along their edges, and a closed result becomes a solid. Unstitch takes a body apart again. Thicken gives surfaces a wall, and Boundary Fill makes solids of the spaces that surfaces, solids, and planes enclose.
- **Surface Analysis.** Check how smooth faces are, on surfaces and solids. Zebra stripes show breaks and kinks, a color map shows curvature, and the continuity report grades each seam as a gap, G0, G1, or G2 by your tolerances.

## Sheet metal

Switch the workspace selector to **Sheet Metal** to make parts that are cut from sheet and bent. It shares the sketches, parameters, bodies, and feature history of the part with the Model and Surface workspaces.

- **Sheet metal rule.** Set the material, thickness, bend radius, K factor, corner gap, corner type, and reliefs once for the part, as numbers or expressions. Operations follow the rule, so a change of the thickness rebuilds the whole part. A new part starts with brushed aluminum, 2 mm thick. The panels of Base Flange and Contour Flange show the rule too: open for the first sheet, and folded into a line after that. To change it later, click **Sheet Metal Rule** in the browser tree. New sheets are made of the rule's material, and change with it unless a body was given a material of its own. Flat patterns are made of what their sheet is; copies and pieces of a body start with its material. An operation can also have values of its own, and **Rule** beside a field returns to the rule.
- **Base Flange and Contour Flange.** Start with a flat plate from a closed profile, or bend a sheet along an open chain of lines and arcs. For a contour flange, draw the part from its side, such as an L or a U, with sharp corners: each corner becomes a bend, and the length goes along the normal of the sketch. The lines are the outer side of the sheet unless you flip it.
- **Flange.** Bend walls from straight edges by 5° to 180°. Choose what the length measures and where the bend stands: inside, outside, or adjacent to the edge. Walls of one operation meet mitered, overlapped, or open, with a gap and with round or square reliefs. Lips on the tips of separate walls are mitered where they would run into each other. Walls can start and end away from the ends of the edge.
- **Hem and Bend.** Fold an edge back over the sheet with a flat, open, rolled, teardrop, or rope hem that keeps the outer size of the sheet or goes past its edge, or bend a flat sheet along a sketch line that crosses it.
- **Unfold and Refold.** Lay some or all bends flat where the part stands, cut across them, and bend the sheet back with the cuts in it.
- **Flat Pattern.** Lay the whole sheet flat beside the model. The flat pattern follows the part. The panel lists its size and every bend with direction, angle, radius, length, and bend allowance. Bend lines show on both sides of the sheet: solid blue where it bends towards you, dashed red where it bends away. The list and the files describe the bends from the side of the face you selected. Save the outline and bend lines as DXF, and the table as CSV. A flat pattern is left out of the masses, the bill of materials, assemblies, and model exports.
- **Nest.** Lay flat patterns out on a sheet with a gap, a margin, and the rotations you allow. Parts may lie in each other's cutouts. The result is a sketch that you can edit and save as DXF. When a flat pattern changes, MirCAD marks the nest as out of date until you lay it out again.

MirCAD finds bends by their geometry, so Flat Pattern and Unfold also work on a body of constant thickness from Extrude or a STEP file. They tell you which face stands in the way when a body cannot be laid flat. Lofted and stamped shapes and bends with a sharp inner corner are not supported. A hem that lies on the sheet stays 0.01 mm above it, so that the two are not joined. Extrude cuts square to the sheet here, so its taper angle is only in the Model workspace. A nest takes up to 500 parts of one thickness from the open part, and turns them by right angles only.

## Assemblies

- **Parts and components.** Keep several parts in one document and switch between them in the header. In the **Assembly** workspace, place parts as components, then move, align, ground, suppress, or isolate them. Editing a part updates every component that uses it. Copy or move bodies into new parts, replace a component's part, or insert parts and whole assemblies from another file.
- **Joints and motion.** Connect components with rigid, revolute, slider, cylindrical, pin-slot, planar, and ball joints, or hold them together in rigid groups. Drag components to move them within their joints, and a mechanism follows the point you hold; hold Alt to move one joint only. Set limits and rest positions, and animate a joint. Motion links make one joint drive another by a ratio, as in a gear train or a rack and pinion.
- **Exploded views.** Separate components automatically or in your own steps, then play the steps or scrub through them. The assembled positions stay unchanged.

## Inspection and workspace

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
| DXF | Save a flat pattern or a nest in millimeters. The outline is on the layer `OUTLINE`, the bend lines on `BEND_UP` and `BEND_DOWN`, and the edge of a nest's sheet on `SHEET`. Lines, arcs, and circles stay exact. |
| CSV | Save the bend table of a flat pattern or the bill of materials. |
| SVG | Import and export 2D geometry in the embedded sketch editor. |

Surfaces are saved in `.mircad` and STEP files, and open shells in a STEP file open as surfaces. STL and 3MF contain solids only, so MirCAD leaves surfaces out and tells you. Stitch or thicken them first to print them.

To prepare an existing part for a slicer, choose **Open** and select its STEP file. Make your edits, save a `.mircad` project so you can return to it later, then choose **File > Export Model…** and select **STL** or **3MF**. The saved project includes the imported bodies and opens without the original STEP file.
