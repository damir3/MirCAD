import { Box3 } from 'three';
import { occurrenceName, poseMatrix, type Pose } from '../assembly';
import { candidatePairs, interferenceRequest, interferences, touchVolume, type Interference, type PlacedBody } from '../assemblyInterference';
import type { MeasurePlacement, MeasureReport, PlacedMeasurePick } from '../measureProtocol';
import type { InterferencePair, InterferenceResult, SeamReport } from '../modelProtocol';
import type { TimelineMarker } from '../partBuildService';
import type { Project } from '../project';
import { gradeSeams, seamClasses, type SeamClass } from '../surfaceAnalysis';
import type { TriedPosition } from './assemblyEdit';
import { contacts, type ContactBody, type ContactBudget } from './contact';
import { bodyNames, type DocumentSource, type PartGeometry, type PartSource } from './documentReport';
import { boundsReport, geometryReference, hasMesh, triple } from './geometryQuery';
import { AgentError, type GeometryRef, type InterferenceCheck, type JointPosition, type SeamCheck, type Triple } from './protocol';

export interface CheckHost {
	/** Which pairs of bodies share material. */
	interference(records: Uint8Array[], pairs: InterferencePair[], signal?: AbortSignal): Promise<InterferenceResult[]>;
	measure(records: Uint8Array[], placements: MeasurePlacement[], picks: PlacedMeasurePick[]): Promise<MeasureReport>;
	/** How the faces of these bodies of a part meet. */
	seams(project: Project, marker: TimelineMarker, bodies: number[]): Promise<SeamReport>;
}

/** What a check reads. The caller says how long it waits for it. */
export interface CheckSource {
	document: DocumentSource;
	part(id: number): PartSource;
	geometry(part: PartSource): Promise<PartGeometry>;
	/** Where the joints place the components. */
	poses(): Promise<ReadonlyMap<number, Pose>>;
	/** Where they would place them with some joints at other values. */
	tryPositions(positions: readonly JointPosition[]): Promise<TriedPosition[]>;
}

const still: Pose = { position: [0, 0, 0], rotation: [0, 0, 0, 1] };
const round = (value: number) => Math.round(value * 1e6) / 1e6 || 0;
const longest = 100;

/** The bodies asked for, or all of them. */
function chosen({ bodies }: PartGeometry, ids: readonly number[] | undefined) {
	const missing = ids?.find(id => !bodies.some(body => body.id === id));
	if (missing !== undefined) throw new AgentError('not_found', `There is no body ${missing}. Bodies: ${bodies.map(({ id }) => id).join(', ') || 'none'}.`);
	return ids ? bodies.filter(({ id }) => ids.includes(id)) : [...bodies];
}

interface Named {
	component?: number;
	body: number;
	name: string;
}

/** A solid to check, with what the answer calls it. In a part, each stands for a component of its own. */
interface Solid extends PlacedBody {
	named: Named;
	owner: Pick<GeometryRef, 'part' | 'component'>;
	shape: ContactBody['body'];
}

async function solidsToCheck(source: CheckSource, { part: id, bodies: ids, assembly, components }: InterferenceCheck): Promise<{ solids: Solid[]; surfaces: number; failures: string[] }> {
	const { document } = source;
	const solids: Solid[] = [], failures: string[] = [];
	let surfaces = 0;
	const add = async (part: PartSource, geometry: PartGeometry, wanted: readonly number[] | undefined, pose: Pose, component?: { id: number; name: string }) => {
		const shown = chosen(geometry, wanted);
		const bodies = shown.filter(hasMesh).filter(({ kind }) => kind === 'solid');
		surfaces += shown.length - bodies.length;
		const records = await geometry.records(bodies.map(({ id }) => id));
		const name = bodyNames(part, geometry.bodies);
		bodies.forEach((body, index) => {
			const record = records[index];
			if (!record) return;
			solids.push({
				occurrence: component?.id ?? body.id, body: body.id, record, positions: body.mesh.positions, pose, shape: body,
				owner: component ? { component: component.id } : { part: part.id },
				named: { ...(component ? { component: component.id } : {}), body: body.id, name: component ? `${component.name}: ${name(body.id)}` : name(body.id) },
			});
		});
	};
	const build = async (part: PartSource) => {
		const geometry = await source.geometry(part);
		if (geometry.failure) failures.push(`${part.name}: ${geometry.failure}`);
		return geometry;
	};
	if (!assembly) {
		const part = source.part(id ?? document.activePart);
		await add(part, await build(part), ids, still);
		return { solids, surfaces, failures };
	}
	const occurrences = document.assembly?.occurrences ?? [];
	const missing = components?.find(entry => !occurrences.some(({ id }) => id === entry));
	if (missing !== undefined) throw new AgentError('not_found', `The assembly has no component ${missing}. get_document lists them.`);
	const wanted = occurrences.filter(({ id, hidden, suppressed }) => components ? components.includes(id) : !hidden && !suppressed);
	const poses = await source.poses();
	const built = new Map<number, PartGeometry>();
	for (const occurrence of wanted) {
		const part = source.part(occurrence.part);
		const geometry = built.get(part.id) ?? await build(part);
		built.set(part.id, geometry);
		await add(part, geometry, undefined, poses.get(occurrence.id) ?? occurrence.pose, { id: occurrence.id, name: occurrenceName(occurrence, document.parts) });
	}
	return { solids, surfaces, failures };
}

/** Checks solids in several arrangements. A pair that stands the same in two of them is checked once. */
async function meetings(host: Pick<CheckHost, 'interference'>, arrangements: readonly (readonly Solid[])[], signal?: AbortSignal): Promise<Interference[][]> {
	const placed: Solid[] = [];
	const asked: [number, number][] = [];
	const places = new Map<string, number>(), known = new Map<string, number>();
	const once = <T>(seen: Map<string, number>, key: string, list: T[], entry: () => T) => {
		const index = seen.get(key) ?? list.push(entry()) - 1;
		seen.set(key, index);
		return index;
	};
	const wanted = arrangements.map(solids => {
		const at = solids.map((solid, index) => once(places, `${index} ${[...solid.pose.position, ...solid.pose.rotation].map(value => value.toFixed(9)).join()}`, placed, () => solid));
		return candidatePairs(solids).map(([a, b]) => ({ pair: [a, b] as [number, number], result: once(known, `${at[a]} ${at[b]}`, asked, () => [at[a], at[b]]) }));
	});
	const { records, pairs } = interferenceRequest(placed, asked);
	const results = pairs.length ? await host.interference(records, pairs, signal) : [];
	return wanted.map((pairs, index) => interferences(arrangements[index], pairs.map(({ pair }) => pair), pairs.map(({ result }) => results[result]), true));
}

const together = ({ a, b }: Interference) => [a.occurrence, a.body, b.occurrence, b.body].join();

/** What several arrangements have in common, to tell it once: the pairs that touch, or share as much, in all of them. */
function common(arrangements: readonly (readonly Interference[])[]): Set<string> {
	const [first, ...others] = arrangements;
	if (!others.length) return new Set();
	const rest = others.map(met => new Map(met.map(pair => [together(pair), pair])));
	return new Set(first.filter(pair => pair.failure === undefined && rest.every(met => {
		const other = met.get(together(pair));
		return other && other.failure === undefined && (pair.volume < touchVolume ? other.volume < touchVolume : Math.abs(other.volume - pair.volume) < 1e-4 * pair.volume);
	})).map(together));
}

/** Measurements that a check may ask for to find where bodies meet along lines and at points. */
const contactMeasurements = 200;
const longestContacts = 5;

/** Which bodies of a part, or components of the assembly, share material: as they stand, or with the joints in other positions. */
export async function checkInterference(host: Pick<CheckHost, 'interference' | 'measure'>, source: CheckSource, request: InterferenceCheck, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const { solids, surfaces, failures } = await solidsToCheck(source, request);
	const separate = new Set(solids.map(({ occurrence }) => occurrence)).size;
	if (separate < 2) {
		const what = request.assembly ? 'components with solids that show' : 'solids';
		throw new AgentError('invalid_request', `There are not two ${what} to check against each other.${failures.length ? ` ${failures.join(' ')}` : ''}`);
	}
	const { positions } = request;
	const tried = positions && await source.tryPositions(positions);
	const arrangements = tried ? tried.map(({ poses }) => solids.map(solid => ({ ...solid, pose: poses.get(solid.occurrence) ?? solid.pose }))) : [solids];
	const found = await meetings(host, arrangements, signal);
	const budget: ContactBudget = { left: contactMeasurements };

	const reached = tried ? found.filter((_met, index) => !tried[index].problems.length) : [];
	const always = common(reached);
	const report = async (solids: readonly Solid[], all: readonly Interference[], left: ReadonlySet<string> = new Set()) => {
		const met = all.filter(pair => !left.has(together(pair)));
		const solid = ({ occurrence, body }: Interference['a']) => solids.find(entry => entry.occurrence === occurrence && entry.body === body)!;
		const names = ({ a, b }: Interference) => ({ a: solid(a).named, b: solid(b).named });
		const where = async ({ a, b }: Interference) => {
			const pair = [solid(a), solid(b)];
			const [first, second] = pair.map(({ shape, record, pose }): ContactBody => ({ body: shape, record, matrix: poseMatrix(pose) }));
			const places = signal?.aborted ? undefined : await contacts(first, second, host.measure, budget);
			if (!places) return {};
			return {
				at: places.slice(0, longestContacts).map(({ type, faces, area, center, bounds }) => ({
					type, ...(area === undefined ? {} : { approxArea: round(area) }), center: triple(center), ...(bounds ? { bounds: boundsReport(bounds) } : {}),
					faces: pair.map(({ shape, owner }, index) => geometryReference(shape, owner, 'face', faces[index])),
				})),
				...(places.length > longestContacts ? { more: places.length - longestContacts } : {}),
			};
		};
		const overlaps = met.filter(({ volume }) => volume >= touchVolume);
		const touching = met.filter(({ volume, failure }) => failure === undefined && volume < touchVolume);
		const failed = met.filter(({ failure }) => failure !== undefined);
		const contactReports: Record<string, unknown>[] = [];
		// In many positions, the same contacts would fill the answer.
		for (const pair of touching.slice(0, longest)) contactReports.push({ ...names(pair), ...(tried && tried.length > 1 ? {} : await where(pair)) });
		return {
			clear: !all.some(({ volume, failure }) => volume >= touchVolume || failure !== undefined),
			interferences: overlaps.slice(0, longest).map(pair => ({
				...names(pair), volume: round(pair.volume),
				...(pair.mesh ? { bounds: boundsReport(new Box3().setFromArray(pair.mesh.positions)) } : {}),
			})),
			...(overlaps.length > longest ? { more: overlaps.length - longest } : {}),
			...(touching.length ? { touching: contactReports } : {}),
			...(failed.length ? { notChecked: failed.map(pair => ({ ...names(pair), reason: pair.failure })) } : {}),
		};
	};

	const reports: Awaited<ReturnType<typeof report>>[] = [];
	for (const [index, met] of found.entries()) reports.push(await report(arrangements[index], met, always));
	const { clear: _clear, ...same } = await report(solids, (reached[0] ?? []).filter(pair => always.has(together(pair))).map(({ mesh: _mesh, ...pair }) => pair));
	const repeated = same.interferences.length + (same.more ?? 0);
	return {
		checked: { [request.assembly ? 'components' : 'bodies']: separate },
		...(tried ? {
			clear: reports.every(({ clear }, index) => clear && !tried[index].problems.length),
			...(always.size ? { inEveryPosition: same } : {}),
			positions: reports.map((entry, index) => {
				const { problems } = tried[index];
				// Where the joints do not close, what they carry stands anywhere.
				return { joints: positions[index], ...(problems.length ? { clear: false, notReached: problems } : { ...entry, ...(repeated ? { interferencesInEveryPosition: repeated } : {}) }) };
			}),
		} : reports[0]),
		...(surfaces ? { surfacesLeftOut: surfaces } : {}),
		...(failures.length ? { buildFailures: failures } : {}),
	};
}

const grades: Record<SeamClass, string> = { gap: 'gap', g0: 'sharp', g1: 'tangent', g2: 'smooth' };

/** How the faces of bodies meet along their edges, the roughest first. */
export async function checkSeams(host: Pick<CheckHost, 'seams'>, source: CheckSource, { part: id, bodies: ids, tolerances, limit }: SeamCheck): Promise<Record<string, unknown>> {
	const part = source.part(id ?? source.document.activePart);
	const geometry = await source.geometry(part);
	if (geometry.failure) throw new AgentError('build_failed', `${part.name} does not build: ${geometry.failure}`);
	const bodies = chosen(geometry, ids);
	if (!bodies.length) throw new AgentError('invalid_request', `${part.name} has no bodies.`);
	const { seams, unmeasured } = await host.seams(part.project, part.marker, bodies.map(({ id }) => id));
	const graded = gradeSeams(seams, tolerances);
	const at = (point: Triple) => point.map(round);
	return {
		total: graded.length,
		counts: Object.fromEntries(seamClasses.map(grade => [grades[grade], graded.filter(entry => entry.grade === grade).length])),
		seams: graded.slice(0, limit).map(({ seam, grade }) => {
			const worst = grade === 'gap' ? seam.gap : grade === 'g0' ? seam.angle : seam.curvature;
			return {
				grade: grades[grade],
				edges: seam.edges.map((edge, index) => {
					const body = seam.bodies[index] ?? seam.bodies[0];
					const key = bodies.find(({ id }) => id === body)?.edges[edge];
					return { part: part.id, body, edge: key ?? null, index: edge };
				}),
				gap: round(seam.gap.value), angle: round(seam.angle.value), curvatureJump: round(seam.curvature.value), worstAt: at(worst.at),
			};
		}),
		...(unmeasured ? { notCompared: unmeasured } : {}),
	};
}
