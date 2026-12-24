import { contentKey } from '../contentKey';
import { resolveBodyMaterials } from '../materials';
import type { ProjectChange } from '../documentController';
import { parameterGraph } from '../parameters';
import type { BodySize, DisplayBody } from '../modelProtocol';
import type { TimelineMarker } from '../partBuildService';
import type { Project } from '../project';
import { bodyNames, type DocumentSource, type PartGeometry, type PartSource } from './documentReport';
import { bodyBounds, boundsReport } from './geometryQuery';
import { PartDraft, type DraftBuilds, type ImportBodies } from './partDraft';
import { AgentError, type PartEdit, type PartOperation } from './protocol';

export interface EditHost extends Omit<DraftBuilds, 'build'> {
	/** Why the document cannot be changed now. */
	blocked(): string | undefined;
	document(): DocumentSource;
	part(id: number): PartSource | undefined;
	geometry(part: PartSource): Promise<PartGeometry>;
	/** Builds a project apart from the one on screen, to a marker of its timeline or to its end. */
	tryBuild(project: Project, marker?: TimelineMarker): Promise<PartGeometry>;
	sizes(records: Uint8Array[]): Promise<(BodySize | null)[]>;
	/** Takes the change in as one undoable step, and waits for the build. False if it could not begin. */
	apply(change: ProjectChange): Promise<boolean>;
}

interface SizedBody {
	body: DisplayBody;
	name: string;
	size?: BodySize | null;
}

const listLimit = 50;
const rounded = (value: number | undefined, name: string) => value === undefined ? {} : { [name]: Math.round(value * 1e4) / 1e4 || 0 };
const same = (a: number | undefined, b: number | undefined) => a === b || Math.abs((a ?? NaN) - (b ?? NaN)) <= 1e-6 * Math.max(1, Math.abs(a ?? 0));

export async function sizedBodies(host: Pick<EditHost, 'sizes'>, part: PartSource, { bodies, records }: PartGeometry): Promise<Map<number, SizedBody>> {
	const name = bodyNames(part, bodies);
	const read = bodies.length ? await records(bodies.map(({ id }) => id)) : [];
	const known = read.flatMap((record, index) => record ? [{ record, index }] : []);
	const sizes = known.length ? await host.sizes(known.map(({ record }) => record)) : [];
	const byIndex = new Map(known.map(({ index }, position) => [index, sizes[position]]));
	return new Map(bodies.map((body, index) => [body.id, { body, name: name(body.id), size: byIndex.get(index) }]));
}

/** What became of the bodies. */
export function bodyChanges(before: ReadonlyMap<number, SizedBody>, after: ReadonlyMap<number, SizedBody>, project: Project) {
	const materials = resolveBodyMaterials(project.bodyMaterials, project.materials);
	const describe = ({ body, name, size }: SizedBody) => ({
		id: body.id, name, kind: body.kind,
		...rounded(size?.volume, 'volume'), ...rounded(size?.area, 'area'),
		...(size?.volume !== undefined && materials?.[body.id]?.density ? rounded(size.volume * materials[body.id].density! / 1000, 'mass') : {}),
		bounds: boundsReport(bodyBounds(body)), faces: body.faceKeys.length,
	});
	const changed: Record<string, unknown>[] = [];
	const added: Record<string, unknown>[] = [];
	for (const [id, entry] of after) {
		const was = before.get(id);
		if (!was) {
			added.push(describe(entry));
			continue;
		}
		const shape = ({ body }: SizedBody) => JSON.stringify([body.kind, body.faceKeys.length, boundsReport(bodyBounds(body))]);
		if (shape(was) === shape(entry) && same(was.size?.volume, entry.size?.volume) && same(was.size?.area, entry.size?.area)) continue;
		changed.push({ ...describe(entry), ...rounded(was.size?.volume, 'volumeBefore') });
	}
	const removed = [...before].filter(([id]) => !after.has(id)).map(([id, { name }]) => ({ id, name }));
	return {
		...(changed.length ? { changed: changed.slice(0, listLimit) } : {}),
		...(added.length ? { added: added.slice(0, listLimit) } : {}),
		...(removed.length ? { removed: removed.slice(0, listLimit) } : {}),
		unchanged: after.size - changed.length - added.length,
	};
}

/** What the build depends on, without the names. */
function shapeKey({ features, sketches, construction, parameters, timelineOrder }: Project): string {
	return contentKey([features.map(({ name: _name, ...feature }) => feature), sketches.map(({ name: _name, ...sketch }) => sketch),
		construction.map(({ name: _name, ...item }) => item), parameters.map(({ name, expression }) => [name, expression]), timelineOrder ?? null]);
}

/**
 * Edits the active part: on a copy first, which is built apart. The document takes the copy over only
 * if every operation worked, nothing that built before fails, and nobody changed the document meanwhile.
 */
export async function editPart(host: EditHost, { expectedVersion, label, operations, dryRun = false, allowBroken = false }: Omit<PartEdit, 'operations'> & { operations: readonly (PartOperation | ImportBodies)[] },
	built: <T>(work: Promise<T>) => Promise<T>, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const checkWanted = () => {
		if (signal?.aborted) throw new AgentError('failed', 'Cancelled. Nothing was changed.');
	};
	const ready = () => {
		checkWanted();
		const reason = host.blocked();
		if (reason) throw new AgentError('busy', `${reason} Nothing was changed.`);
		const document = host.document();
		if (document.version !== expectedVersion) {
			throw new AgentError('version_conflict', 'The document changed since you read it. Nothing was changed. Read what you need again and retry with the new version.', { version: document.version });
		}
		return document;
	};
	const document = ready();
	const part = host.part(document.activePart)!;
	const context = {
		project: part.project, marker: part.marker, splitBodies: part.splitBodies ?? new Map<number, number[]>(),
		otherParts: document.parts.filter(({ id }) => id !== part.id), assembly: document.assembly,
		featureName: (project: Project, id: number) => {
			const index = project.features.findIndex(feature => feature.id === id);
			return document.featureName(project.features[index], index);
		},
		bodyName: (project: Project, id: number) => bodyNames({ ...part, project }, known.bodies)(id),
		checkWanted,
		build: (project: Project, marker: TimelineMarker) => built(host.tryBuild(project, marker)),
		placeSketch: (...args: Parameters<EditHost['placeSketch']>) => built(host.placeSketch(...args)),
		projectFace: (...args: Parameters<EditHost['projectFace']>) => built(host.projectFace(...args)),
		buildSketch: (...args: Parameters<EditHost['buildSketch']>) => built(host.buildSketch(...args)),
		pieces: (...args: Parameters<EditHost['pieces']>) => built(host.pieces(...args)),
	};
	const rolledBack = part.marker !== undefined;
	const known = await built(rolledBack ? host.tryBuild(part.project) : host.geometry(part));
	const before = await sizedBodies(host, part, known);
	const draft = new PartDraft(context);
	await draft.apply(operations);

	const { project } = draft;
	const next: PartSource = { ...part, project };
	const reshaped = shapeKey(project) !== shapeKey(part.project);
	const trial = reshaped ? await built(host.tryBuild(project)) : known;
	const names = new Map([...project.features.map(({ id }): [number, string] => [id, context.featureName(project, id)]),
		...project.sketches.map(({ id, name }): [number, string] => [id, name])]);
	const problems = [...trial.problems ?? []].map(([id, problem]) => ({ id, name: names.get(id) ?? '', problem }));
	const fresh = problems.filter(({ id }) => !known.problems?.has(id));
	const stopped = trial.failure && !known.failure && !fresh.length ? trial.failure : undefined;
	if ((fresh.length || stopped) && !allowBroken) {
		// What fails first is the cause of most of what follows.
		const order = project.timelineOrder ?? project.features.map(({ id }) => id);
		const [first, ...rest] = fresh.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
		const cause = first ? `“${first.name}”: ${first.problem}${rest.length ? ` Then ${rest.length} more.` : ''}` : stopped;
		throw new AgentError('build_failed', `The part would not build. ${cause} `
			+ 'Nothing was changed. Correct the edit, or make it anyway with allowBroken: true.', { problems: fresh });
	}
	const bodies = bodyChanges(before, reshaped ? await sizedBodies(host, next, trial) : before, project);
	if (!dryRun) {
		ready();
		if (!await host.apply({ project, marker: draft.marker, renames: draft.renames, label })) {
			throw new AgentError('busy', 'MirCAD could not take the change now. Nothing was changed. Try again.');
		}
	}
	const { values } = parameterGraph(project.parameters);
	const users = draft.usersOfChangedParameters();
	return {
		applied: !dryRun,
		version: host.document().version, part: { id: part.id, name: part.name },
		...(draft.changedParameters.size ? { parameters: Object.fromEntries([...draft.changedParameters].map(name => [name, values.get(name)])) } : {}),
		...draft.report(),
		bodies,
		...(draft.deleted.length ? { deleted: draft.deleted } : {}),
		...(problems.length ? { problems } : {}),
		...(users.length ? { alsoChanges: users } : {}),
		...(draft.marker !== undefined ? { note: 'The timeline is rolled back, so the model on screen does not have all of these bodies. They are of the whole timeline.' } : {}),
	};
}
