# Example models

The `.mircad` files are both the examples that MirCAD opens from its Examples submenu and the models that tests open. A new file joins the submenu by itself; `patched-panel` and `robot-arms` are left out of it in [`main.ts`](../../frontend/src/main.ts).

The files themselves are the source: no script writes them. Make and change them in MirCAD, or with its [MCP server](../../mcp).

[`example-files.test.ts`](../example-files.test.ts) opens every one, builds its parts, and checks that joints hold the same places and that bodies keep their sizes. After adding a model or changing one on purpose, write the sizes anew and look at the difference in [`example-sizes.json`](../example-sizes.json):

```bash
UPDATE_EXAMPLE_SIZES=1 npm test
```

## Mechanisms

| File | What it shows |
| --- | --- |
| `engine` | A crankshaft with connecting rods and pistons that slide in a block. |
| `excavator` | An excavator's boom, dipper arm and bucket, moved by three hydraulic cylinders. |
| `four-bar` | A crank and rocker, a closed loop of four revolute joints. Animate "Drive": the crank turns all the way round while the rocker swings. |
| `gear-train` | Three gears in mesh and a rack, turned together by motion links. Animate "Drive". |
| `gearbox` | Two shafts and a pair of gears between plates, held by screws, with an exploded view. |
| `hinged-box` | A box whose lid turns on two hinges. |
| `robot-arms` | Seven arms of 10 parts and 50 components, to measure the speed of Assembly with. |
| `scissor-lift` | A platform on three tiers of crossed arms, with sliders at one side. |
| `slotted-lever` | A crank whose pin runs in the slot of a lever, with a pin-slot joint. |
| `stewart` | A platform on six legs that change their length, with ball joints. |
| `strut-lid` | A lid held by two struts, whose rods slide in their tubes. |
| `vise` | A vise whose screw moves the jaw: a motion link gives the lead, and a planar joint keeps the workpiece on the bed. |

## Sheet metal

| File | What it shows |
| --- | --- |
| `sheet-metal-box` | An enclosure with flanges, hems and cuts across the bends, driven by parameters. |
| `sheet-metal-holder` | A tool holder from a contour flange, with a bend, a hem and a pattern of holes. |
| `sheet-metal-shelf` | A wall box with a shelf and a divider that lock in it with tabs and slots, laid flat and nested. |
| `plywood-wine-rack` | A plywood rack for 18 bottles: a box with finger joints, and a grid of square cells turned by 45°, whose sheets go into each other with Cross Slots and lock in the box with leaning tabs. Parameters set the pitch of the grid, the depth and the thickness, and the box follows. The slots are as wide as the sheets, and the sheet metal rule has a cut width of 0.15 mm, so that DXF files make up for what a laser burns away. |

## Surfaces and solids

| File | What it shows |
| --- | --- |
| `mouse` | Walls, a crown and the ground plane that enclose a solid. |
| `patched-panel` | One hole three times, patched to touch, to be tangent and to keep the curvature. |
| `propeller` | A ship propeller driven by parameters: six 3D splines, whose points are formulas, carry the surfaces of a blade without a single sketch. They are stitched into a solid, filleted at the hub and repeated around it. |
| `ribbon-lamp` | Surface Loft connects two 3D splines directly to form the brass shade. One sketch defines both folds at the end of the strip. A mirror repeats the wing and foot on the other side. |
| `screwdriver` | A parametric Phillips screwdriver with a two-component handle, built through the MirCAD skill and MCP. A loft along four 3D spline rails shapes the grip. Six panels of the red core show through the black overmold, and a loft along a sketch rail cuts the flutes of the tip. |
| `usb-cable` | A cable coiled along a spline in space between two plugs, which parameters place. |
| `vase` | A revolved surface and a flat patch, stitched and thickened into a solid. |

`half-cap.step` is not an example: a test imports it.

The screwdriver opens at 230 mm overall length: a 105 mm handle with a hexagonal collar, and
125 mm of Ø6 steel, the last 17 mm of which are the black tip. It has four solids that touch and
do not overlap: core, overmold, shaft and tip. All its Parameters have descriptions; `gripLength`
and `totalLength` are derived. The grip loft has a reference length, and a scale feature after it
sets the real one. The flutes of the tip keep their length when `tipLength` changes.
