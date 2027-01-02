import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gcodeExtensions, isGcodeFile } from '../frontend/src/cam/gcodeExtensions';
import { machineNotes, readGcode, type GcodeFile } from '../frontend/src/cam/gcodeFile';
import { hintedTool, toolHint } from '../frontend/src/cam/gcodeTools';
import { starterMachines } from '../frontend/src/cam/camMachine';
import { toolName } from '../frontend/src/cam/camTool';
import { near } from './camBench';

const open = (name: string) => readGcode(readFileSync(`tests/gcode/${name}`, 'utf8'), 'mm');
const read = (...lines: string[]) => readGcode(lines.join('\n'), 'mm');
const places = ({ moves }: GcodeFile) => moves.map(({ x, y, z }) => [x, y, z].map(value => Math.round(value * 1e3) / 1e3 || 0));
const names = ({ sections }: GcodeFile) => sections.map(({ name, tool }) => `${name} T${tool}`);
const wrong = ({ problems }: GcodeFile) => problems.map(({ text }) => text);
const hints = ({ tools }: GcodeFile) => tools.map(({ number, hint }) => `T${number} ${hint ? toolName(hintedTool(hint, 1, 1)!) : '?'}`);

test('a program in the style of Fusion for Haas is read with its operations and tools', () => {
	const file = open('fusion-haas.nc');
	assert.deepEqual(names(file), ['2D Pocket1 T1', 'Drill1 T3', '2D Chamfer1 T5']);
	assert.deepEqual(hints(file), ['T1 Ø12 Flat End Mill', 'T3 Ø5 118° Drill'.replace(' 118°', ''), 'T5 Ø6 90° V-Bit']);
	// Cutter compensation is the only thing that changes the path and is not followed.
	assert.deepEqual(wrong(file), ['G41 shifts the path by the radius that is set in the control. MirCAD shows the path without it.']);
	assert.deepEqual(file.problems[0].lines, [56]);
	assert.deepEqual([file.unit, file.saysUnit, file.offsets, file.speed], ['mm', true, [54], 9000]);
	assert.deepEqual(file.notes, ['Where the tool goes to be changed or to a place of the machine is not shown. That way has to be clear.']);
	// Three holes of four pecks.
	const drilled = file.moves.filter(({ kind, tool }) => tool === 3 && kind === 'line');
	assert.equal(drilled.length, 12);
	assert.deepEqual([...new Set(drilled.map(({ x, y }) => `${x} ${y}`))], ['10 10', '50 10', '50 30']);
	near(file.box!.min[2], -13.5);
});

test('arcs that stand upright are followed', () => {
	const file = open('fusion-grbl.nc');
	assert.deepEqual(wrong(file), []);
	assert.deepEqual(names(file), ['2D Contour1 T2']);
	assert.deepEqual(hints(file), ['T2 Ø3.175 Flat End Mill']);
	// G18: half a circle in XZ from x = -5 to -2, which goes up with G3.
	const first = file.moves.filter(({ line }) => line === 18);
	assert.ok(first.length > 10);
	for (const { x, z } of first) near(Math.hypot(x + 3.5, z + 3), 1.5, 1e-9);
	assert.ok(Math.abs(Math.max(...first.map(({ z }) => z)) + 1.5) < 0.01);
	// G19: a quarter in YZ.
	const second = file.moves.filter(({ line }) => line === 21);
	for (const { y, z } of second) near(Math.hypot(y - 10, z + 1), 2, 1e-9);
	assert.deepEqual(places(file).at(-1), [40, 12, 15]);
});

test('G18 and G19 turn the way of the standard', () => {
	// G2 turns clockwise as seen from the end of the third axis, so in XZ it is the other way round for who stands in front.
	const middle = (plane: string, to: string, center: string) => {
		const { moves } = read('G21 G90 G0 X0 Y0 Z0', `${plane} G2 ${to} ${center} F100`);
		return moves[Math.round(moves.length / 2)];
	};
	assert.ok(middle('G18', 'X10 Z0', 'I5 K0').z < -4.9);
	assert.ok(middle('G19', 'Y10 Z0', 'J5 K0').z > 4.9);
	assert.ok(middle('G17', 'X10 Y0', 'I5 J0').y === 0);
});

test('a program in the style of FreeCAD is read', () => {
	const file = open('freecad-linuxcnc.ngc');
	assert.deepEqual(names(file), ['Profile T1', 'Drilling T1']);
	assert.deepEqual(hints(file), ['T1 Ø6 Flat End Mill']);
	assert.equal(file.sections[1].changed, false);
	assert.deepEqual(wrong(file), ['An arc has K, which is not in its plane. It was passed over.']);
});

test('inches, subprograms and cycles in G91 are read', () => {
	const file = open('mastercam-fanuc.nc');
	assert.equal(file.unit, 'inch');
	assert.deepEqual(wrong(file), ['Variables, conditions and calculations are not read.']);
	assert.deepEqual(file.problems[0].lines, [28]);
	assert.deepEqual(hints(file), ['T1 Ø12.7 Flat End Mill', 'T2 M6.35×1 Tap']);
	// The subprogram goes on twice from where the arc ends.
	const [, second] = places(file).filter((_, index) => file.moves[index].line === 32);
	assert.deepEqual(second, [0.5 * 25.4 + 0.5 * 25.4, -0.25 * 25.4 + 0.25 * 25.4 + 0.25 * 25.4, -0.25 * 25.4].map(value => Math.round(value * 1e3) / 1e3));
	const taps = file.moves.filter(({ tool, kind, z }) => tool === 2 && kind === 'line' && z < 0);
	assert.deepEqual(taps.map(({ x }) => Math.round(x / 25.4 * 1e3) / 1e3), [1, 1.5, 2, 2.5]);
});

test('G92 and G52 move the zero', () => {
	assert.deepEqual(places(read('G21 G90', 'G0 X10 Y10 Z5', 'G92 X0 Y0', 'G0 X5 Y5', 'G52 X1 Y0', 'G0 X0 Y0', 'G52 X0 Y0', 'G92.1', 'G0 X0 Y0')), [[10, 10, 5], [15, 15, 5], [11, 10, 5], [0, 0, 5]]);
	const start = read('G21 G90', 'G92 X0 Y0 Z0', 'G1 Z-1 F100', 'G1 X10', 'M30');
	assert.deepEqual(places(start), [[0, 0, -1], [10, 0, -1]]);
	assert.deepEqual([start.problems.length, start.problems[0].harmless], [1, true]);
});

test('feeds may be given by the time of a block or the turn of the spindle', () => {
	const feeds = ({ moves }: GcodeFile) => moves.flatMap(move => move.kind === 'rapid' ? [] : [Math.round(move.feed)]);
	assert.deepEqual(feeds(read('G21 G90 G0 X0 Y0 Z0', 'G93', 'G1 X10 F2', 'G1 X30 F2', 'G94', 'G1 X40 F500')), [20, 40, 500]);
	assert.deepEqual(feeds(read('G20 G90 G0 X0 Y0 Z0 S1000 M3', 'G95', 'G1 X1 F.01')), [254]);
	const without = read('G21 G90 G0 X0 Y0 Z0', 'G93', 'G1 X10 F2', 'G1 X30');
	assert.match(wrong(without)[0], /^There is no feed/);
});

test('an arc may have several turns', () => {
	const { moves, problems } = read('G21 G90 G0 X10 Y0 Z0', 'G3 X-10 Y0 Z-5 I-10 J0 P3 F100');
	assert.deepEqual([problems.length, moves.length], [0, 4]);
	for (const [index, z] of [-2, -4, -5].entries()) near(moves[index + 1].z, z);
});

test('centers of arcs that are places are found out', () => {
	const arcs = ['G21 G90 G0 X100 Y50 Z0', 'G2 X110 Y40 I100 J40 F100', 'G2 X100 Y30 I100 J40', 'G2 X90 Y40 I100 J40'];
	const file = read(...arcs, 'M30');
	assert.deepEqual(wrong(file), []);
	assert.match(file.notes[0], /^I and J are read as places/);
	// One that says so itself is taken at its word.
	assert.equal(read('G91.1', ...arcs).problems[0].count, 3);
});

test('what cannot be followed is told once, with its lines, and the rest is still played', () => {
	const file = read('G21 G90 G0 X0 Y0 Z5', 'G1 Z-1 F100', 'G123 X5', 'G1 X10 A30', 'G1 X20 A60', 'M77', 'G2 X30 Y0 I3 J0', 'G68 R30', 'G1 X40', '$H', 'M98 P55', 'IF [#1 EQ 2] GOTO 5', 'M30');
	assert.deepEqual(file.problems.map(({ text, lines, count, harmless }) => [text, lines.join(), count, harmless]), [
		['G123 is not known.', '3', 1, false], ['The rotary axis A is not followed.', '4,5', 2, false], ['The arc does not end on its circle. A straight line is shown.', '7', 1, false],
		['G68 turns the program, which MirCAD does not do.', '8', 1, false], ['Commands of GRBL that start with $ are not read.', '10', 1, false], ['It calls O55, which is not in the file.', '11', 1, false],
		['Variables, conditions and calculations are not read.', '12', 1, false], ['M77 is not known. It was passed over.', '6', 1, true],
	]);
	assert.deepEqual(places(file).at(-1), [40, 0, -1]);
});

test('a program ends even if its subprograms never do', () => {
	assert.match(wrong(read('G21 G90 G0 X0 Y0 Z0', 'O10', 'M98 P10'))[0], /too deep/);
	assert.match(wrong(read('O1', 'M98 P10 L99999999', 'M30', 'O10', 'M99'))[0], /too long/);
});

test('a start that is not given is made up, and told', () => {
	const file = read('G1 X10 F100', 'T1', 'X20', 'M30');
	assert.deepEqual(places(file), [[0, 0, 0], [10, 0, 0], [20, 0, 0]]);
	assert.match(wrong(file)[0], /where the tool is when a cut starts/);
	assert.deepEqual(file.notes, ['The program does not say what its numbers are in. They are read as millimeters.', 'The program does not start the spindle.']);
	near(readGcode('G0 X1 Y1 Z1', 'inch').moves[0].x, 25.4);
	// After a change of the tool the height is not known, and the last one may be in the part.
	assert.deepEqual(places(read('G21 G90 T1 M6', 'G0 X0 Y0 Z5', 'G1 Z-2 F100', 'T2 M6', 'G1 X10')).slice(2), [[0, 0, 5], [10, 0, 5]]);
});

test('files that hold no program give nothing', () => {
	for (const text of ['', '\uFEFF\n\n', 'BEGIN PGM 14 MM\nL X+10 Y+5 R0 FMAX', '<html></html>']) assert.equal(readGcode(text, 'mm').moves.length, 0);
	assert.ok(isGcodeFile('Plate.NC') && !isGcodeFile('plate.step') && gcodeExtensions.includes('.tap'));
});

test('comments name operations only where they are about one', () => {
	const talkative = Array.from({ length: 60 }, (_, index) => [`(now to ${index})`, `G1 X${index}`]).flat();
	assert.deepEqual(names(read('G21 G90 G0 X0 Y0 Z0', 'F100', ...talkative)), ['Program T0']);
});

test('tools are known by what comments say about them', () => {
	const told = (text: string, scale = 1) => {
		const hint = toolHint(text, scale), made = hint && hintedTool(hint, 1, 1);
		return made && `${hint.number ?? '-'} ${toolName(made)}`;
	};
	for (const [text, expected, scale] of [
		['T1 D=6. CR=0. - ZMIN=-5. - flat end mill', '1 Ø6 Flat End Mill'], ['T2 D=8. CR=1. - ZMIN=-5. - bullnose end mill', '2 Ø8 R1 Bull Nose End Mill'],
		['T4 D=6. CR=3. - ZMIN=-5. - ball end mill', '4 Ø6 Ball End Mill'], ['T6 D=6. CR=0. - ZMIN=-12. - right hand tap', '6 M6×1 Tap'],
		['TC: 6mm Endmill', '- Ø6 Flat End Mill'], ['Tool 3: End Mill {1/4 inch}', '3 Ø6.35 Flat End Mill'], ['T1 | 6. FLAT ENDMILL | H1', '1 Ø6 Flat End Mill'],
		['TOOL - 2 DIA. OFF. - 2 LEN. - 2 DIA. - .25 1/4 FLAT ENDMILL', '2 Ø6.35 Flat End Mill', 25.4], ['V-Bit (60 deg 12.7 mm)', '- Ø12.7 60° V-Bit'],
		['TOOL/MILL,0.125, 0.000, 0.000, 0.00', '- Ø3.175 Flat End Mill', 25.4], ['T7 D5 Drill - Z min -8', '7 Ø5 Drill'], ['M5x0.8 tap', '- M5×0.8 Tap'],
		['Drill1', undefined], ['2D Pocket1', undefined], ['Change the tool', undefined], ['Mill the outline', undefined],
	] as const) assert.equal(told(text, scale), expected, text);
});

test('a program is held against the machine of its setup', () => {
	const file = open('fusion-haas.nc'), router = starterMachines().find(({ control }) => control === 'grbl')!;
	assert.deepEqual(machineNotes(file, 54, { ...router, maxSpeed: 8500, maxFeed: 700, name: 'Router' }), ['The spindle of Router goes up to 8500 rpm, not 9000.', 'Router cuts at up to 700 mm/min, not 800.']);
	assert.deepEqual(machineNotes(file, 55, undefined), ['The program is in G54, and the setup in G55.']);
});
