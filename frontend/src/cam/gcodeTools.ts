import type { CamTool, ToolKind } from './camTool';
import { toolProblem } from './camTool';
import { newTool } from './toolLibrary';

/** What a comment in a program says about a tool. Sizes are in the unit of the program until it is known. */
export interface ToolHint {
	/** Its number, if the comment has it. */
	number?: number;
	kind: ToolKind;
	diameter: number;
	corner?: number;
	angle?: number;
	pitch?: number;
}

/** The first that fits is taken, so that a "ball end mill" is no flat one and a "center drill" no usual one. */
const kinds: readonly (readonly [RegExp, ToolKind])[] = [
	[/\btap\b|\btapping\b/i, 'tap'],
	[/ball|spherical/i, 'ball'],
	[/bull|\bradius mill|corner radius|toroid/i, 'bull'],
	[/counter ?sink|\bc'?sink\b/i, 'countersink'],
	[/\bv[- ]?(?:bit|carve|cutter|groove)\b|chamfer|engrav/i, 'vbit'],
	[/(?:spot|center|centre)[- ]?drill|\bspot\b/i, 'vbit'],
	[/drill|reamer/i, 'drill'],
	[/end ?mill|endmill|\bflat\b|face ?mill|slot ?mill|\bmill\b|router|square|compression|cutter/i, 'flat'],
];

const inch = 25.4;
const fraction = String.raw`(?:\d+[ -])?\d+\/\d+`, decimal = String.raw`\d+\.?\d*|\.\d+`;
const sized = new RegExp(String.raw`(${fraction}|${decimal})\s*(mm|in(?:ch(?:es)?)?\b|"|″)`, 'i');

/** A number that may be a fraction, such as 1/4 or 1-1/2. */
function amount(text: string): number {
	const parts = /^(?:(\d+)[ -])?(\d+)\/(\d+)$/.exec(text.trim());
	return parts ? Number(parts[1] ?? 0) + Number(parts[2]) / Number(parts[3]) : Number(text);
}

/** What a comment tells of a tool, in mm, or nothing when it is about something else. `scale` is how many mm the unit of the program has. */
export function toolHint(comment: string, scale: number): ToolHint | undefined {
	// TOOL/MILL, diameter, corner radius, height, angle
	const simulator = /\bTOOL\/(MILL|DRILL)\s*,([\d.\s,]+)/i.exec(comment);
	if (simulator) {
		const [diameter, corner = 0, , angle = 0] = simulator[2].split(',').map(Number);
		if (!(diameter > 0)) return;
		const kind: ToolKind = /drill/i.test(simulator[1]) ? 'drill' : angle > 0 ? 'vbit' : corner >= diameter / 2 - 1e-6 && corner > 0 ? 'ball' : corner > 0 ? 'bull' : 'flat';
		return { kind, diameter: diameter * scale, ...(kind === 'bull' ? { corner: corner * scale } : {}), ...(kind === 'vbit' ? { angle: Math.min(179, angle * 2) } : {}) };
	}
	const kind = kinds.find(([pattern]) => pattern.test(comment))?.[1];
	if (!kind) return;
	const named = /\bT(?:ool)?\s*(?:no\.?|number|#)?\s*[:=-]?\s*(\d{1,4})\b(?!\s*(?:mm|\.\d|\/\d|"|in\b))/i.exec(comment);
	const field = (names: string) => {
		const found = new RegExp(String.raw`(?:^|[^A-Za-z])(?:${names})\s*[=:]?\s*(${fraction}|${decimal})(\s*mm|\s*in\b|")?`, 'i').exec(comment);
		if (!found) return;
		const unit = found[2]?.trim().toLowerCase();
		return amount(found[1]) * (unit === 'mm' ? 1 : unit ? inch : scale);
	};
	let diameter: number | undefined, pitch: number | undefined;
	const thread = kind === 'tap' ? /\bM(\d+(?:\.\d+)?)(?:\s*[x×*-]\s*(\d*\.?\d+))?/i.exec(comment) : null;
	if (thread) [diameter, pitch] = [Number(thread[1]), thread[2] ? Number(thread[2]) : undefined];
	diameter ??= field(String.raw`D|DIA|DIAM|DIAMETER|Ø|⌀`);
	if (diameter === undefined) {
		const size = sized.exec(comment);
		if (size) diameter = amount(size[1]) * (/^mm$/i.test(size[2]) ? 1 : inch);
	}
	// A bare size is taken only right before the kind of the tool: "1/4 FLAT ENDMILL", "6. FLAT END MILL".
	if (diameter === undefined) {
		const bare = new RegExp(String.raw`(?:^|[\s|:,-])(${fraction}|${decimal})\s+(?:[A-Za-z-]+\s+){0,2}(?:end ?mill|drill|mill|bit|tap|cutter|counter ?sink|reamer)`, 'i').exec(comment);
		if (bare) diameter = amount(bare[1]) * (bare[1].includes('/') ? inch : scale);
	}
	if (!diameter || !(diameter > 0.01 && diameter < 500)) return;
	const corner = field('CR|CORNER RADIUS|CORNER|R'), degrees = /(\d+(?:\.\d+)?)\s*(?:deg|°)/i.exec(comment);
	// Posts of Fusion say "flat end mill" and a corner of 0.
	const shape: ToolKind = kind === 'flat' && corner && corner < diameter / 2 - 1e-6 && /\bCR\b/i.test(comment) ? 'bull' : kind;
	const angle = degrees ? Number(degrees[1]) : undefined, pointed = shape === 'drill' || shape === 'vbit' || shape === 'countersink';
	return {
		...(named ? { number: Number(named[1]) } : {}), kind: shape, diameter,
		...(shape === 'bull' && corner ? { corner: Math.min(corner, diameter / 2) } : {}), ...(shape === 'tap' && pitch ? { pitch } : {}),
		// Chamfer mills are given by half of their angle there.
		...(pointed && angle ? { angle: Math.min(179, shape === 'drill' || angle > 60 || !/TAPER/i.test(comment) ? angle : angle * 2) } : {}),
	};
}

/** A tool as a program tells of it. What it does not say is as usual. */
export function hintedTool(hint: ToolHint, id: number, number: number): CamTool | undefined {
	const round = (value: number) => Math.round(value * 1e4) / 1e4;
	const made = newTool(id, number, hint.kind, round(hint.diameter));
	const tool: CamTool = { ...made, ...(hint.corner ? { corner: round(hint.corner) } : {}), ...(hint.angle ? { angle: hint.angle } : {}), ...(hint.pitch ? { pitch: hint.pitch } : {}) };
	return toolProblem(tool) ? undefined : tool;
}

/** Whether a tool is the one that a program tells of. */
export const fitsHint = ({ kind, diameter, corner, angle }: CamTool, hint: ToolHint): boolean => {
	const near = (a: number, b: number | undefined, by = 0.01) => b === undefined || Math.abs(a - b) < by;
	return kind === hint.kind && near(diameter, hint.diameter) && near(corner, hint.corner) && near(angle, hint.angle, 0.5);
};
