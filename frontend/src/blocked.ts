/** What a button waits for when there is nothing for the user to do. */
export const waitFor = {
	document: 'Wait until the document is ready.',
	model: 'Wait until the model is built.',
	preview: 'Wait for the preview.',
} as const;

/** What a tool that adds to a body, or cuts it, lacks when there is none. */
export const needsSolid = 'Needs a solid to work on: make one first.';
export const savedObjectType = 'The object type cannot change in a saved operation: make a new one.';
export const needsPartialExtent = 'A full turn has no direction: set Extent Type to Partial.';
export const needsTarget = 'Choose the target body.';

export const needsWebGL = 'Needs WebGL 2: turn on graphics acceleration in the browser.';

/**
 * Disable a button for a reason, which its tooltip tells, or enable it when there is none. Say what
 * to do for the button to work. An icon button passes its `name`, which stays above the reason.
 */
export function setBlocked(button: Pick<HTMLButtonElement, 'disabled' | 'title'>, reason: string | undefined, name = ''): void {
	button.disabled = reason !== undefined;
	button.title = [name, reason].filter(Boolean).join('\n');
}
