# AI agents

An AI agent on your computer that supports [MCP](https://modelcontextprotocol.io) can read, build, and check models in MirCAD through a local server. Choose one of two modes:

- **In Chrome**, the agent works in the document open in the [live editor](https://damir3.github.io/MirCAD/), and you see each change. Follow [Connection](#connection) below.
- **Without a browser**, add `--headless`. The agent works on files immediately. See [Work without a browser](#work-without-a-browser) for limitations.

MirCAD itself sends the document nowhere, but the agent's provider receives what the agent reads.

An edit is one step of Undo. MirCAD first builds a copy of the part with all the changes. If one cannot be made, or an operation that worked would fail, nothing changes. An edit of the assembly is refused if a joint does not close. The agent cannot change anything while you have a sketch, a tool, or a dialog open.

## Run with npx

Use Node.js 20 or later with npm. Your MCP client starts the server over standard input and output. The [npm package](https://www.npmjs.com/package/mircad-mcp) includes the geometry kernels of MirCAD and SVG Sketcher, so you need no checkout, local build, or separate SVG Sketcher server.

The MCP server and agent skill use [MATL-1.0](../README.md#license). Review the terms before distributing either tool or selling an integration.

Add the following server to your MCP client.

```json
{
  "mcpServers": {
    "mircad": {
      "command": "npx",
      "args": ["-y", "mircad-mcp@0.2.1"]
    }
  }
}
```

For Claude Code or Codex, run one of these commands instead.

```bash
claude mcp add mircad -- npx -y mircad-mcp@0.2.1
```

```bash
codex mcp add mircad -- npx -y mircad-mcp@0.2.1
```

To work on files without a browser, append `--headless` to the command or to `args`.

## Connection

Ask the agent for the MirCAD status. It gives you a link to open, or a code for **File → Connect Agent…** in a tab that is already open. MirCAD asks before it connects. **Agent** in the header shows the connection. Its menu lists the agent's latest changes and ends the connection.

Chrome guards your computer from sites on the web, so the live editor may connect only after you allow it to access other apps and services on this device. If you chose otherwise before, change it in the settings of the site, next to its address. A local copy of the app needs no permission.

## MirCAD skill

The optional [skill](../skills/mircad/SKILL.md) guides the agent through modeling, making sheet metal parts, rebuilding parts from meshes, checking dimensions, working with assemblies, milling parts, and exporting files. It works in both modes and needs the MCP server.

Copy the `skills/mircad` folder into your agent's skills directory. From the repository root on macOS or Linux, for Claude Code:

```bash
mkdir -p ~/.claude/skills && cp -R skills/mircad ~/.claude/skills/
```

For Codex:

```bash
mkdir -p "${CODEX_HOME:-$HOME/.codex}/skills" && cp -R skills/mircad "${CODEX_HOME:-$HOME/.codex}/skills/"
```

Start a new conversation and try “Use the mircad skill to make a 60 × 40 × 5 mm plate with a centered Ø12 mm hole. Change the width to 80 mm, verify the volume, and save plate.mircad and plate.step.”

## Options

Add them to the arguments of the server.

| Option | Purpose |
| --- | --- |
| `--app <url>` | Where MirCAD is served. The default is `https://damir3.github.io/MirCAD/`. |
| `--root <folder>` | A folder whose files the agent may open and write. Repeat it for more folders. |
| `--headless [file]` | Work [without a browser](#work-without-a-browser). |
| `--pairing <file>` | Where the port and the token are kept. The default is `~/.mircad/mcp.json`. |

## Tools

- `get_status` reports the open document and the state of the last build.
- `get_document` describes the parameters, the timeline and bodies of a part, the length and the least bend radius of its splines, its references, and the assembly with its exploded view. It gives the sheet metal rule and the size and bends of flat patterns, and can list the bill of materials and the milling setups with their tools, operations, and holes.
- `find_geometry` finds faces and edges by type, direction, radius, operation, or nearness to a point.
- `read_reference` finds the planes, cylinders, cones, and spheres of an imported mesh with their sizes, and gives its section by a plane as lines, circles, arcs, and splines.
- `measure` gives exact sizes, distances, angles, volume, mass, and center of mass.
- `screenshot` returns a picture of the 3D view, from any side, of some bodies or components only, with or without references, close to a face, an edge, or a point, or cut open. If the agent asks for it, MirCAD opens the Model, Assembly, or Manufacture workspace first. In Manufacture, it shows a setup or one of its operations.
- `check` finds bodies or components that share material or touch, and tells where. It can try the assembly with its joints in other positions, without changing the document. It also shows how smoothly faces meet along their edges.
- `try_motion` takes joints through a range of values, without changing the document. It tells whether the mechanism can follow, how far each joint goes, and where chosen points move, and it can compare the motion with formulas.
- `describe_operations` explains to the agent how to draw sketches, which operations it can add, how to make sheet metal parts, how joints work, and how to set up milling, with examples.
- `edit_part` draws sketches with constraints and dimensions, and adds any solid, surface, or sheet metal operation of MirCAD, and construction geometry, also on a mesh. That includes splines in space for cables, hoses, and bent wires. A sketch can take curves from the section of a mesh. It sets the sheet metal rule and lays flat patterns out on a sheet. It puts references in place, changes parameters, sketches, materials, and the settings of operations, moves the timeline marker, and suppresses, renames, or deletes items. One edit can build a whole part. If the part is not the active one, MirCAD opens it first.
- `edit_document` adds, copies, renames, and deletes parts, and opens one for `edit_part`.
- `edit_assembly` places parts as components and joins them, sets limits and values of joints, adds motion links and rigid groups, and makes the steps of the exploded view.
- `edit_cam` makes and changes milling tools, setups, and operations. Toolpaths are made within the edit, and one that cannot be made refuses it. The answer gives the heights, the lowest place, and the time of each operation. It also opens G-code files from other programs.
- `simulate` plays the program of a setup, or one from a G-code file, on its stock. It tells the time, the collisions, the cuts into the part, and what is left of the stock, at any moment. In a tab, it can return a picture of that moment.
- `undo_redo` takes the agent's own changes back, or makes them again.
- `set_view` opens the Model, Surface, Sheet Metal, Assembly, or Manufacture workspace, turns the camera and frames the model, and shows or hides bodies, sketches, construction geometry, sections, and references. Files written with `save_copy` open the same way.
- `new_document` starts an empty document.
- `open_file` opens a MirCAD or STEP file, adds a STEP file's bodies to the part, inserts a file into the assembly, or adds an STL or 3MF file as a reference.
- `save_copy` writes the document to a `.mircad` file.
- `export_model` writes a part or the assembly to STEP, STL, or 3MF, a flat pattern or a nest to DXF, and a bend table to CSV.
- `export_gcode` writes the program of a milling setup for the control of its machine, and a Setup Sheet on request. MirCAD reads the program back and simulates it first. With a collision, nothing is written unless the agent asks for it explicitly. G-code is experimental and used at your own risk: the agent has to show you a warning and get your agreement before it writes a program. Check each program above the stock before you cut.

## Access and files

The server accepts connections only from this computer, only from MirCAD's own addresses, and only with the token in the link. It keeps the port and the token in `~/.mircad/mcp.json`.

The agent opens and writes files only in the folder the server was started in. To allow other folders instead, use `--root <folder>`. A server started in your home folder or above it may use no files until you add one. A file can have up to 256 MB.

The agent replaces a file only if it asks for that explicitly. If your document has unsaved changes, MirCAD asks you before the agent opens another one or starts a new one.

## Work without a browser

With `--headless`, the server keeps the document itself, and no MirCAD tab is needed. Name a `.mircad` or STEP file to start with, or none for an empty document:

```bash
npx -y mircad-mcp@0.2.1 --headless part.mircad --root models
```

The agent has the same tools, except `screenshot` and the picture of `simulate`. Machines that you added in your browser are not known there, so the agent describes yours or takes a typical one. Only `save_copy` keeps its work: what is in no file is lost when the server stops. The server may read the file you name even if it is not in a `--root` folder.

Without a browser, the server uses Liberation Sans, Serif, and Mono for text in Arial, Times New Roman, and Courier New. Letter outlines can differ from those of the fonts on your computer.

## Run from source

Set up the project with Rust as described in the [development prerequisites](../README.md#prerequisites). Build MirCAD first, because the server uses its geometry kernels.

```bash
git clone --recurse-submodules https://github.com/damir3/MirCAD.git
cd MirCAD
npm ci && npm run build
npm --prefix mcp ci && npm --prefix mcp run build
```

Use `node` as the command and the absolute path to `mcp/dist/mircad-mcp.mjs` as its first argument. It works with a browser and with `--headless`.

To work in a local copy of the app, start it with `npm run dev` and pass `--app http://127.0.0.1:5174/` to the server. Agents that read [`.mcp.json`](../.mcp.json), such as Claude Code, find a server with this setting when you start them in the repository. Its files are then those of the repository.

## Build and test

After you change or update MirCAD, run `npm run build` again and then build the server: it takes copies of the geometry kernels. With the project built [from source](#run-from-source), test the server from the repository root.

```bash
npm --prefix mcp test
npm --prefix mcp run test:package
```

The package test runs the npm archive with `npx` offline in a temporary folder and checks the example from the skill. To make an archive to try in your client, run `(cd mcp && npm pack --pack-destination dist)` and replace `mircad-mcp@0.2.1` with `file:` and the absolute path of the archive.

## Release the MCP server

Only a stable tag of the form `mcp-vX.Y.Z` starts [publication](../.github/workflows/publish-mcp.yml). Ordinary pushes to `main` update the website and keep the current npm version. Publish a new version when users need an updated server, geometry kernel, or bundled skill, and update the version in this guide and the README.

For a patch release, start from an up-to-date `main` with a clean working tree. Choose `minor` or `major` instead of `patch` when appropriate.

```bash
(cd mcp && npm version patch --no-git-tag-version)
tag="mcp-v$(node -p "require('./mcp/package.json').version")"
git add mcp/package.json mcp/package-lock.json
git commit -m "Release $tag"
git tag "$tag"
git push --atomic origin main "$tag"
```

GitHub Actions checks the tag against `mcp/package.json`, builds both kernels, tests the app and the server, and publishes the tested archive with provenance. Only the publish job can request an OIDC token. The npm trusted publisher points to `damir3/MirCAD` and `publish-mcp.yml`. Keep that setting in sync if the repository or workflow is renamed.
