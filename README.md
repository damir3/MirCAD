# MirCAD

MirCAD is a parametric 3D CAD editor that runs in your browser. Design solid parts from constrained sketches, assemble them with moving joints, and prepare them for 3D printing. Change a parameter or an earlier feature, and the geometry that depends on it is rebuilt. Sketch solving and solid modeling run locally on your computer.

**[Open the live demo](https://damir3.github.io/MirCAD/)** · [Quick Start](#quick-start) · [All features](./docs/features.md) · [AI agents](./docs/ai-agents.md)

![An excavator arm with hydraulic cylinders in the Assembly workspace, with its components listed on the right](./docs/images/assembly.webp)

## Quick Start

Open the [live demo](https://damir3.github.io/MirCAD/), or [run MirCAD locally](#development).

1. Choose **New Sketch**, select a plane, and draw a closed profile.
2. Click **Finish Sketch**, then choose **Extrude** and select the profile in the 3D view.
3. To build an assembly, switch the workspace selector in the header from **Model** to **Assembly**.

To start from a ready-made model, choose **File > Examples**. There are mechanisms such as an excavator, a gear train, and a vise, sheet metal parts, parts with milling programs, and parametric models such as a propeller, a screwdriver, and a USB cable. The [list of examples](./tests/assets/README.md) says what each one shows.

## Features

| Solid modeling | Surface modeling | Sheet metal |
| --- | --- | --- |
| ![A USB cable coiled along a spline in space, in the Model workspace](./docs/images/modeling.webp) | ![A ship propeller with blades made from surfaces, in the Surface workspace](./docs/images/surface.webp) | ![A tool holder bent from one sheet, in the Sheet Metal workspace](./docs/images/sheet-metal.webp) |

- **Sketches and parameters.** Draw constrained profiles with curves and text, open SVG and DXF drawings, or trace an image. Use expressions such as `width / 2` in dimensions and features.
- **Solid modeling.** Extrude, revolve, loft along rails, and sweep. Add fillets, chamfers, shells, drafts, embossing, cell grids, and patterns.
- **Splines in space.** Run 3D splines through points set by numbers, formulas, or the model, and use them as paths for pipes and cables or as rails and edges of surfaces.
- **Gears, holes, and threads.** Generate gears, racks, worms, and timing belts with their pulleys. Add standard holes, threads, lead screws, and bottle necks.
- **Feature history.** Edit, suppress, or insert operations at any step of the timeline.
- **Modeling after a mesh.** Import an STL, 3MF, or 3D scan, and build an exact part after its recognized faces and sections.
- **Surface modeling.** Create, trim, stitch, and thicken surfaces, and check how smoothly they meet.
- **Sheet metal.** Bend flanges, hems, and folds that follow one rule for thickness and radius, lock sheets together with tabs, fingers, and slots, then save flat patterns and nested sheets as DXF.
- **Assemblies.** Connect components with joints and motion links, drag mechanisms, and make exploded views.
- **Materials.** Choose plastics, metals, wood, and stone from the library, or create your own. Their densities give the masses of parts.
- **Inspection.** Measure sizes and masses, cut sections, find interference, and export a bill of materials.
- **AI agents.** Let an agent that supports [MCP](https://modelcontextprotocol.io) [build and check models](#connect-an-ai-agent) in the open document, or work on files without a browser.

The [feature guide](./docs/features.md) describes each of them in detail.

### File formats

| Format | Open or import | Save or export |
| --- | --- | --- |
| `.mircad` | Editable project | Editable project |
| STEP | Solids, surfaces, and assemblies | Solids, surfaces, and assemblies |
| STL, 3MF | Meshes as references to build after | Solids for 3D printing |
| DXF | 2D geometry in a sketch | Sketches, and flat patterns and nests of sheet metal parts |
| SVG | 2D geometry in a sketch | 2D geometry of a sketch |
| CSV | – | Bend tables and bills of materials |

Keep the `.mircad` project as your working file: only it stores the parameters and the feature history. See [file format details](./docs/features.md#file-formats).

## Connect an AI agent

An AI agent on your computer can build parts and assemblies in the document you have open, and you see each change as it is made. You need Node.js 20 or newer and an agent that supports MCP. Nothing has to be built.

1. Add the server to your agent. In Claude Code:

   ```bash
   claude mcp add mircad -- npx -y mircad-mcp@0.2.1
   ```

   In Codex:

   ```bash
   codex mcp add mircad -- npx -y mircad-mcp@0.2.1
   ```

2. Ask the agent for a MirCAD connection link. Open it in Chrome and click **Connect**.
3. Tell the agent what to make, for example: “Make a 60 × 40 × 5 mm plate with a centered Ø12 mm hole.”

Each edit is one step of **Undo**. To work on files without a browser, add `--headless` to the command.

The optional [MirCAD skill](./skills/mircad/SKILL.md) teaches an agent to model with parameters, check the result, and keep an editable project. The [agent guide](./docs/ai-agents.md) covers its installation, other MCP clients, the tools, and access to files.

## Development

### Prerequisites

- Install [Node.js](https://nodejs.org/en/download) with npm. The project’s CI uses Node.js 24.
- Install [Rust](https://rustup.rs/) via rustup.

Then install the WebAssembly target and the project’s pinned version of `wasm-bindgen`.

```bash
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.105 --locked
```

### Run locally

```bash
git submodule update --init --recursive
npm ci
npm run dev
```

Open [MirCAD on localhost](http://127.0.0.1:5174). Vite reloads the page after TypeScript changes and rebuilds WebAssembly after Rust changes.

### Builds and tests

```bash
npm run typecheck      # frontend types
npm run build          # kernels and production app, in dist/
npm test               # frontend and WebAssembly tests, after a build
cargo test --locked    # Rust modeling tests
```

See the [development guide](./docs/development.md) for the architecture, debugging, and offline testing, and the [agent guide](./docs/ai-agents.md#build-and-test) for the MCP server.

## License

The MirCAD editor remains under [Apache License 2.0](./LICENSE). Bundled third-party components retain their own licenses: the version number in the header opens their list, which `npm run build` writes to `dist/THIRD-PARTY-NOTICES.txt`.

The sky and some of the material textures are from [Poly Haven](https://polyhaven.com), under CC0. The other textures were generated for MirCAD. [The list of sources](./frontend/src/assets/SOURCES.txt) has the names and authors.

The [MCP server](./mcp/LICENSE) and [agent skill](./skills/mircad/LICENSE) are source available under the MirCAD Agent Tools License 1.0 (MATL-1.0).

Personal use, internal business use, paid design work and sales of the resulting designs or products are royalty-free. Commercial redistribution, hosted access for paying customers and paid integrations specifically targeting these tools require a separate written license. This includes paid skills that call a separately installed server, even as an optional dependency. The provider obtains the license. End users need no additional license for otherwise permitted use.

For commercial licensing, contact [Damir Sagidullin](mailto:damir3@gmail.com).
