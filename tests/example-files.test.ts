import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import test, { after } from 'node:test';
import type { Vec3 } from '../frontend/src/assembly';
import { solveAssembly } from '../frontend/src/assemblySolver';
import { evaluatedJoint, originFrame, savedValues } from '../frontend/src/jointEvaluation';
import { resolveSnap } from '../frontend/src/jointSnaps';
import type { PartBuild } from '../frontend/src/partBuildService';
import { setup } from './automationBench';

const folder = 'tests/assets';
const files = readdirSync(folder).filter(name => name.endsWith('.mircad'));

/** How far, in mm, a place may be from where the file has it. */
const tolerance = 1e-3;
const apart = (a: Readonly<Vec3>, b: Readonly<Vec3>) => Math.hypot(...a.map((value, axis) => value - b[axis]));

/** The volume of each solid and the area of each surface, by file, part and body. */
type Sizes = Record<string, Record<string, Record<string, { volume: number } | { area: number }>>>;

/**
 * What the examples measured last. After changing an example on purpose, write it anew and look at
 * the difference: UPDATE_EXAMPLE_SIZES=1 npm test
 */
const sizesFile = 'tests/example-sizes.json';
const updating = Boolean(process.env.UPDATE_EXAMPLE_SIZES);
const expected = JSON.parse(readFileSync(sizesFile, 'utf8')) as Sizes;
const measured: Sizes = {};
/** How much of its size a body may gain or lose. */
const sizeTolerance = 1e-5;

test('there are examples to open, and sizes of no others', () => {
	assert.ok(files.length);
	if (!updating) assert.deepEqual(Object.keys(expected).filter(name => !files.includes(name)), []);
});

/** Without the last digits, which change from one kernel to another. */
const rounded = (_key: string, value: unknown) => typeof value === 'number' ? Number(value.toPrecision(9)) : value;

after(() => {
	if (!updating) return;
	// One that did not build keeps what it measured before.
	const all = files.flatMap(name => measured[name] ?? expected[name] ? [[name, measured[name] ?? expected[name]]] : []);
	writeFileSync(sizesFile, `${JSON.stringify(Object.fromEntries(all), rounded, '\t')}\n`);
});

function compareSizes(name: string): void {
	const saved = expected[name];
	assert.ok(saved, `${name} has no sizes in ${sizesFile}. Write them with UPDATE_EXAMPLE_SIZES=1 npm test`);
	const bodies = (sizes: Sizes[string]) => Object.entries(sizes).flatMap(([part, list]) =>
		Object.entries(list).flatMap(([body, size]) => Object.entries(size).map(([kind, value]) => [`${part}, body ${body}, ${kind}`, value] as const)));
	const now = new Map(bodies(measured[name]));
	const before = bodies(saved);
	assert.deepEqual([...now.keys()].sort(), before.map(([body]) => body).sort(), 'The bodies are not those it had');
	for (const [body, value] of before) {
		const size = now.get(body)!;
		assert.ok(Math.abs(size - value) <= sizeTolerance * Math.abs(value), `${body}: ${size}, was ${value}`);
	}
}

// Files name faces and edges, some by their place in the kernel's list. An example that opens and
// builds may still have its joints on other faces, so what they hold is compared with the file.
for (const name of files) test(`${name} opens, builds and stands as it was saved`, async () => {
	const { documents, run, part, partBuild, sizes } = setup();
	await run('openFile', { name, data: readFileSync(`${folder}/${name}`).toString('base64'), use: 'document' });

	const builds = new Map<number, PartBuild>();
	const made: Sizes[string] = {};
	for (const { id, name: title } of documents.parts) {
		const source = part(id)!;
		const build = await partBuild(source);
		assert.equal(build.failure, undefined, title);
		assert.deepEqual([...build.problems ?? []], [], title);
		if (source.project.features.length) assert.ok(build.bodies.length, `${title} has no bodies`);
		builds.set(id, build);
		const bodies = [...build.records ?? []];
		const measures = await sizes(bodies.map(([, record]) => record));
		made[`${id} ${title}`] = Object.fromEntries(bodies.map(([body], index) => [body, measures[index]]));
	}
	measured[name] = made;
	if (!updating) compareSizes(name);

	const { assembly, parameterValues } = documents;
	if (!assembly) return;
	const parts = new Map(assembly.occurrences.map(({ id, part }) => [id, part]));
	const buildOf = (occurrence: number) => builds.get(parts.get(occurrence)!)!;
	for (const joint of assembly.joints) for (const side of ['child', 'parent'] as const) {
		const { occurrence, snap, frame } = joint[side];
		if (snap.kind === 'fixed') continue;
		const what = `${joint.name ?? `joint ${joint.id}`}, ${side}`;
		const found = resolveSnap(buildOf(occurrence), snap);
		assert.ok(found, `${what}: its place is gone`);
		assert.ok(apart(found.origin, frame.origin) < tolerance, `${what}: at ${found.origin}, saved at ${frame.origin}`);
		assert.ok(apart(found.z, frame.z) < tolerance, `${what}: along ${found.z}, saved along ${frame.z}`);
	}

	const { joints, poses } = solveAssembly({ ...assembly, joints: assembly.joints.map(joint => evaluatedJoint(joint, parameterValues)) }, {
		frame: origin => originFrame(origin, buildOf(origin.occurrence)), guess: savedValues(assembly.joints),
	});
	assert.deepEqual([...joints].filter(([, status]) => status !== 'ok' && status !== 'suppressed'), []);
	for (const { id, name: component, pose } of assembly.occurrences) {
		const { position } = poses.get(id)!;
		assert.ok(apart(position, pose.position) < tolerance, `${component ?? id}: at ${position}, saved at ${pose.position}`);
	}
});
