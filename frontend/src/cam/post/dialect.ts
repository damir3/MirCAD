import type { ControlKind } from '../camMachine';
import type { DrillCycleMoves } from '../toolpath';

/** How a control wants its programs, by its manual. */
export interface Dialect {
	/** Of the files. */
	extension: string;
	/** A percent sign in the first and the last line, and a program number. */
	percent: boolean;
	numbered: boolean;
	/** How many digits the program number has. */
	digits: number;
	/** Numbers without a point may be read as thousandths. */
	points: boolean;
	/** Comments may only have capitals. */
	capitals: boolean;
	/** The modes that a program starts with, a block each. */
	start: readonly string[];
	/** The block that takes the tool up to the top of the machine. */
	home: readonly string[];
	/** T M6 and G43 H. */
	lengths: boolean;
	/** The codes of its drilling cycles. One that is missing is written move by move. */
	cycles: Partial<Record<DrillCycleMoves['kind'], string>>;
	/** Tapping needs a block before it, or cannot be done. */
	tap: 'none' | 'floating' | 'rigid';
	rigid?: (speed: string) => string;
	dwell(seconds: string): string;
	highestTool: number;
}

const modes = 'G17 G21 G40 G49 G80 G90 G94';
const cycles = { drill: 'G81', peck: 'G83', chip: 'G73', tap: 'G84' } as const;
const dwell = (seconds: string) => `G4 P${seconds}`;

/** GRBL 1.1 has no cycles, no G43 with a number and no M6; its blocks are at most 80 characters long. */
const grbl: Dialect = {
	extension: 'nc', percent: false, numbered: false, digits: 0, points: false, capitals: false, start: ['G17 G21 G40 G90 G94'],
	// At zero it would press its limit switch again, which stops the program.
	home: ['G53 G0 Z-5'], lengths: false,
	cycles: {}, tap: 'none', dwell, highestTool: 255,
};

/** Without a tolerance, G64 lets LinuxCNC cut corners as much as the speed asks for. */
const linuxcnc: Dialect = {
	extension: 'ngc', percent: false, numbered: false, digits: 0, points: false, capitals: false, start: [`${modes} G91.1`, 'G64 P0.01'], home: ['G53 G0 Z0'], lengths: true,
	// Its G84 does not turn the spindle with the feed.
	cycles, tap: 'floating', dwell, highestTool: 9999,
};

const fanuc: Dialect = {
	extension: 'nc', percent: true, numbered: true, digits: 4, points: true, capitals: true, start: [modes], home: ['G91 G28 Z0.', 'G90'], lengths: true,
	cycles, tap: 'rigid', rigid: speed => `M29 S${speed}`, dwell: seconds => `G4 X${seconds}`, highestTool: 9999,
};

export const dialects: Record<ControlKind, Dialect> = {
	grbl,
	// It knows M6, which runs a macro or an automatic changer of its configuration.
	fluidnc: grbl,
	linuxcnc,
	mach3: { ...linuxcnc, extension: 'tap', start: [`${modes} G91.1`, 'G64'] },
	fanuc,
	// It taps rigid without a code for it.
	haas: { ...fanuc, digits: 5, home: ['G53 G0 Z0.'], rigid: undefined, dwell },
};
