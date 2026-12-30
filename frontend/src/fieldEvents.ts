/** Keeps edits of fields from listeners on the document, where password managers wait for them: iCloud Passwords
 * looks for a sign-in form in the whole page on each of these events, which takes about a second here as the
 * page has hundreds of fields. MirCAD's own listeners there must use the capture phase. */
export function keepFieldEventsInside(body: HTMLElement): void {
	for (const type of ['input', 'focusin']) body.addEventListener(type, event => event.stopPropagation());
}
