# Development

Set up the project as described in the [README](../README.md#development).

## Architecture

The TypeScript frontend uses Three.js for the 3D viewport. The SolidCore geometry kernel runs in a Web Worker as Rust/WebAssembly and handles solid modeling, measurement, interference checks, STEP exchange, and tessellation for STL and 3MF export. The 2D workspace embeds [SVG Sketcher](https://github.com/damir3/SVGSketcher) from the pinned Git submodule.

## Development server

`npm run dev` serves the 3D app and its embedded sketch editor from source. It applies CSS updates, reloads the page for TypeScript and HTML changes, and rebuilds the corresponding WebAssembly module after Rust changes.

In browser DevTools, use **Sources** to set breakpoints in the original TypeScript, including `frontend/src/modelWorker.ts` under the modeling worker. The development server runs without the offline service worker.

## Production build and offline cache

To test the production build and its offline cache, serve `dist/` on a separate port with Python 3.

```bash
npm run build
python3 -m http.server 4173 --bind 127.0.0.1 --directory dist
```

On the first visit, the service worker caches the app, the sketch editor, and both WebAssembly modules in the background. Once browser DevTools show it as activated, you can reopen MirCAD at the same address while offline.

## Builds and tests

- `npm run typecheck` checks the frontend TypeScript.
- `npm test` runs the frontend and WebAssembly integration tests. Run `npm run build` first to generate the WebAssembly files used by the tests.
- `cargo test --locked` runs the Rust modeling tests.
- `npm run build:kernel` builds the 3D kernel and standalone probe. Serve `web/` to run the probe in a browser.

The MCP server has [its own build and tests](./ai-agents.md#build-and-test).

To build with another compatible SVG Sketcher revision, set `SVG_SKETCHER_SOURCE` to a checkout of that revision before running `npm run build`.

## Example models

The assemblies in [`tests/assets`](../tests/assets) include a hinged box, a gear train, a row of robot arms, a four-bar linkage, and an excavator with hydraulic linkages. For surfaces, there is a vase (revolved, patched, stitched, and thickened), a computer mouse filled between its walls and crown, and a panel with one hole patched three ways to compare in Surface Analysis. For sheet metal, there is an enclosure with flanges, hems, a slot across a bend, a flat pattern, and four of them nested on a sheet. A tool holder starts with a contour flange and adds side flanges with offsets, a hem, a bend along a sketch line, holes, and a flat pattern. A shelf box locks together with tabs and slots, and its five sheets are nested on one blank.
