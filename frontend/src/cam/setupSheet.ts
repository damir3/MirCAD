import type { CamSetup } from './camData';
import { controlLabels, coolants, toolChangeLabels, type CamMachine } from './camMachine';
import { operationLabels, type CamOperation } from './camOperation';
import type { OperationPath } from './camPaths';
import { clockText } from './camTime';
import { toolName, type CamTool } from './camTool';
import type { PostedProgram } from './post/program';
import { lowest } from './post/writer';
import { axisLabels, fromZero, originText, stockText, type SetupGeometry } from './setupGeometry';
import type { SimulationProgram } from './simProgram';

export interface SheetOperation {
	name: string;
	/** Such as "Pocket". */
	kind: string;
	tool: CamTool;
	speed: number;
	feed: number;
	/** The lowest place of the tip. */
	low: number;
	/** In seconds. */
	time: number;
}

/** All that stands on the sheet for the one who sets the machine up. Lengths are in mm. */
export interface SetupSheet {
	document: string;
	setup: string;
	part: string;
	date: string;
	machine: CamMachine;
	offset: number;
	stock: string;
	/** Where the program zero is, in words, and where the box of the stock is from there. */
	zero: string;
	axis: string;
	box: { min: readonly number[]; max: readonly number[] };
	fixtures: readonly string[];
	files: readonly { name: string; program?: number; tools: readonly number[] }[];
	operations: readonly SheetOperation[];
	/** In seconds. */
	total: number;
	changes: number;
	warnings: readonly string[];
	/** An image of the setup, as a data address. */
	picture?: string;
}

const number = new Intl.NumberFormat('en', { maximumFractionDigits: 2, useGrouping: false });
const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const text = (value: string) => value.replace(/[&<>"']/g, letter => escapes[letter]);
const coolantNames: Record<typeof coolants[number], string> = { off: 'Off', mist: 'Mist', flood: 'Flood' };

const table = (heads: readonly string[], rows: readonly (readonly (string | number)[])[]) => `<table>
<thead><tr>${heads.map((head, column) => `<th${typeof rows[0]?.[column] === 'number' ? ' class="number"' : ''}>${text(head)}</th>`).join('')}</tr></thead>
<tbody>${rows.map(row => `<tr>${row.map(cell => typeof cell === 'number' ? `<td class="number">${number.format(cell)}</td>` : `<td>${text(cell)}</td>`).join('')}</tr>`).join('\n')}</tbody>
</table>`;

/** What a sheet is made of. `operations` are those of the program, in its order. */
export interface SheetSource {
	document: string;
	setup: CamSetup;
	machine: CamMachine;
	part: string;
	bodyName(id: number): string;
	geometry: SetupGeometry;
	operations: readonly { operation: CamOperation; tool: CamTool; path: OperationPath }[];
	posted: PostedProgram;
	/** The program as it was simulated, for its times. */
	program?: SimulationProgram;
	warnings: readonly string[];
	picture?: string;
}

/** What goes on the sheet of a program. Nothing without a stock. */
export function setupSheet({ document, setup, machine, part, bodyName, geometry, operations, posted, program, warnings, picture }: SheetSource): SetupSheet | undefined {
	if (!geometry.stock) return;
	const { up } = setup.frame;
	const times = program?.operations.map(({ first, count }) => count ? program.ends[first + count - 1] - program.starts[first] : 0);
	return {
		document, setup: setup.name, part, date: new Date().toLocaleString('en', { dateStyle: 'long', timeStyle: 'short' }),
		machine, offset: setup.offset, stock: stockText(geometry.stock), zero: originText(setup.frame.origin),
		axis: up.kind === 'axis' ? axisLabels[up.axis] : setup.frame.flip ? 'Into the chosen face' : 'Out of the chosen face',
		box: fromZero(geometry.stock, geometry), fixtures: setup.fixtures.map(bodyName),
		files: posted.files.map(({ name, program: number, operations: made }) => ({ name, program: number, tools: [...new Set(made.map(index => operations[index].tool.number))] })),
		operations: operations.map(({ operation, tool, path }, index) => ({
			name: operation.name, kind: operationLabels[operation.kind], tool, speed: Math.round(operation.speed), feed: operation.feeds.cut, low: lowest(path.moves), time: times?.[index] ?? 0,
		})),
		total: program?.totals.all ?? 0, changes: program?.totals.changes ?? 0, warnings: [...warnings, ...posted.warnings], ...(picture ? { picture } : {}),
	};
}

/** A page to print and take to the machine. It needs nothing besides itself. */
export function setupSheetPage(sheet: SetupSheet): string {
	const { machine, operations, box, fixtures } = sheet;
	const tools = [...new Map(operations.map(({ tool }) => [tool.id, tool])).values()].sort((a, b) => a.number - b.number);
	const facts: [string, string][] = [
		['Part', sheet.part], ['Machine', `${machine.name} (${controlLabels[machine.control]})`], ['Work offset', `G${sheet.offset}`], ['Program zero', sheet.zero], ['Tool axis', sheet.axis],
		['Stock', sheet.stock], ['Stock from zero', ['X', 'Y', 'Z'].map((axis, index) => `${axis} ${number.format(box.min[index])} … ${number.format(box.max[index])}`).join(', ')],
		...fixtures.length ? [['Fixtures', fixtures.join(', ')] as [string, string]] : [], ['Coolant', coolantNames[machine.coolant]],
		...sheet.changes ? [['Next tool', toolChangeLabels[machine.toolChange]] as [string, string]] : [],
		['Time', `${clockText(sheet.total)}${sheet.changes ? ` with ${sheet.changes} tool ${sheet.changes === 1 ? 'change' : 'changes'}` : ''}`],
	];
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${text(`${sheet.document} ${sheet.setup}`)}</title>
<style>
body { max-width: 190mm; margin: 10mm auto; padding: 0 5mm; color: #1b2733; background: #fff; font: 10.5pt/1.4 system-ui, sans-serif; }
h1 { margin: 0; font-size: 18pt; }
h2 { margin: 7mm 0 2mm; font-size: 12pt; }
p { margin: 1mm 0; }
.date { color: #5b6b7a; }
.top { display: flex; gap: 6mm; align-items: flex-start; margin-top: 4mm; }
.top > * { flex: 1; min-width: 0; }
dl { display: grid; grid-template-columns: auto 1fr; gap: 1mm 4mm; margin: 0; }
dt { color: #5b6b7a; }
dd { margin: 0; overflow-wrap: anywhere; }
img { width: 100%; max-height: 80mm; object-fit: contain; border: 1px solid #cfd8e0; border-radius: 2mm; }
table { width: 100%; border-collapse: collapse; font-size: 9.5pt; }
th, td { padding: 1.2mm 2mm; border-bottom: 1px solid #cfd8e0; text-align: left; vertical-align: top; }
th { color: #5b6b7a; font-weight: 600; }
:is(th, td).number { text-align: right; font-variant-numeric: tabular-nums; }
tr { break-inside: avoid; }
li { margin: 1mm 0; }
@media print { body { margin: 0; max-width: none; padding: 0; } }
</style>
</head>
<body>
<h1>${text(sheet.document)}: ${text(sheet.setup)}</h1>
<p class="date">${text(sheet.date)}</p>
<div class="top">
<dl>${facts.map(([name, value]) => `<dt>${text(name)}</dt><dd>${text(value)}</dd>`).join('\n')}</dl>
${sheet.picture?.startsWith('data:image/png;base64,') ? `<div><img alt="The setup" src="${text(sheet.picture)}"></div>` : ''}
</div>
<h2>Programs</h2>
${table(['File', 'Number', 'Tools'], sheet.files.map(({ name, program, tools }) => [name, program === undefined ? '' : `O${program}`, tools.map(tool => `T${tool}`).join(', ')]))}
<h2>Tools</h2>
${table(['', 'Tool', 'Diameter', 'Flutes', 'Stickout', 'Lowest Z'], tools.map(tool => [`T${tool.number}`, toolName(tool), tool.diameter, tool.flutes, tool.stickout, Math.min(...operations.filter(entry => entry.tool.id === tool.id).map(({ low }) => low))]))}
<h2>Operations</h2>
${table(['', 'Operation', 'Type', 'Tool', 'rpm', 'mm/min', 'Lowest Z', 'Time'], operations.map(({ name, kind, tool, speed, feed, low, time }, index) => [String(index + 1), name, kind, `T${tool.number}`, speed, feed, low, clockText(time)]))}
${sheet.warnings.length ? `<h2>Before you start</h2>\n<ul>${sheet.warnings.map(warning => `<li>${text(warning)}</li>`).join('\n')}</ul>` : ''}
</body>
</html>
`;
}
