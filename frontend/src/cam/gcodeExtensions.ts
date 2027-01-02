/** What a file with a program for a milling machine may be called. */
export const gcodeExtensions = ['.nc', '.ngc', '.tap', '.cnc', '.gcode', '.gc', '.g', '.eia', '.iso', '.min', '.mpf', '.din', '.txt'] as const;
export const isGcodeFile = (name: string): boolean => gcodeExtensions.some(extension => name.toLowerCase().endsWith(extension));
