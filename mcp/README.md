# MirCAD MCP server

Create parametric 3D parts and assemblies, edit STEP models, make sheet metal parts with flat patterns, rebuild parts from STL and 3MF meshes, check dimensions and joint motion, set up and simulate 2.5D and 3D milling, and export STEP, STL, 3MF, DXF or G-code. Includes the MirCAD modeling kernel, milling simulation, embedded SVG Sketcher and a [MirCAD agent skill](https://github.com/damir3/MirCAD/blob/main/skills/mircad/SKILL.md).

## Connect

With Node.js 20 or newer, configure your MCP client to launch `npx -y mircad-mcp`. In Codex, run the following command.

```sh
codex mcp add mircad -- npx -y mircad-mcp
```

Ask the agent for a connection link. Open it in Chrome and choose **Connect** in [MirCAD](https://damir3.github.io/MirCAD/). Use `--app http://127.0.0.1:5174/` to work with a local development server.

To work entirely on files, append `--headless` to the command. Use `--root /path/to/models` to choose a folder for reading and writing. A headless session loses unsaved work when it stops.

Try “Make a 60 × 40 × 5 mm plate with a centered Ø12 mm hole. Make the width adjustable, verify the volume, save plate.mircad and export plate.step.”

See the [agent guide](https://github.com/damir3/MirCAD/blob/main/docs/ai-agents.md) for other clients, tools, file access and limitations. To install the optional MirCAD skill, copy the `dist/skills/mircad` folder from this package into your agent's skills directory.

## Licensing

The MCP server and bundled agent skill use the [MirCAD Agent Tools License 1.0](https://github.com/damir3/MirCAD/blob/main/mcp/LICENSE). The full text is in the package root and alongside the skill.

Personal use, internal business use, paid design work and sales of the resulting designs or products are royalty-free. Commercial redistribution, hosted access for paying customers and paid integrations specifically targeting these tools require a separate written license. This includes paid skills that call a separately installed server, even as an optional dependency. The provider obtains the license. End users need no additional license for otherwise permitted use.

For commercial licensing, contact [Damir Sagidullin](mailto:damir3@gmail.com).

The MirCAD editor remains under Apache 2.0. See `dist/LICENSE-APACHE-2.0` and `dist/THIRD-PARTY-NOTICES.txt` for bundled components. The server uses Liberation Sans, Serif and Mono for sketch text under the SIL Open Font License in `dist/headless/fonts/Liberation-OFL.txt`. The editor has only Liberation Sans and takes other fonts from the computer, so letter outlines can differ.
