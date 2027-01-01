import type { FromRule } from './sheetRule';

const ruleTitles = {
	followed: 'The value of the sheet metal rule. Click to keep it as a value of this operation.',
	own: 'Take the value from the sheet metal rule',
};

/**
 * A number an operation takes from the sheet metal rule until it is given its own, or from elsewhere with other
 * `titles`. The button beside the field, `<id>-rule`, tells which it is and switches between them; so does
 * typing a number. While there is no value to take, the field is empty.
 */
export class RuleField {
	private readonly toggle: HTMLButtonElement;
	private followed = false;
	private shown = true;
	/** What the field had when it last followed the rule: going back to it, as Escape does, follows again. */
	private left: string | undefined;

	constructor(private readonly field: HTMLInputElement, private readonly ruleValue: () => number | undefined, private readonly changed: () => void,
		private readonly titles = ruleTitles) {
		this.toggle = document.getElementById(`${field.id}-rule`) as HTMLButtonElement;
		this.toggle.onclick = () => {
			this.follow(!this.followed);
			this.changed();
		};
		field.addEventListener('input', () => {
			if (!this.shown) return;
			if (this.followed) this.release();
			else if (this.left !== undefined && field.value === this.left) this.follow(true);
			this.render();
		});
	}

	/** Whether the number is the rule's. */
	get following(): boolean {
		return this.shown && this.followed;
	}

	/** Show a saved value, or that of the rule for `null`. */
	load(value: FromRule): void {
		this.shown = true;
		this.left = undefined;
		this.followed = value === null;
		if (value !== null) this.field.value = String(value);
		this.refresh();
	}

	/** The field is used for something the rule has no say in. */
	unload(): void {
		this.shown = this.followed = false;
		this.render();
	}

	/** Leave the rule with the number as it is. */
	release(): void {
		if (!this.followed) return;
		this.left = this.ruleText();
		this.followed = false;
		this.render();
	}

	private follow(follow: boolean): void {
		this.followed = follow;
		this.left = undefined;
		this.refresh();
	}

	private ruleText(): string {
		return String(this.ruleValue() ?? '');
	}

	/** Show the number the rule has now, unless it is being edited. */
	refresh(): void {
		const value = this.ruleText();
		if (this.following && this.field.value !== value) this.field.value = value;
		this.render();
	}

	private render(): void {
		const { toggle } = this;
		toggle.hidden = !this.shown;
		toggle.setAttribute('aria-pressed', String(this.followed));
		toggle.title = this.followed ? this.titles.followed : this.titles.own;
		this.field.closest('.inspector-param-row')!.classList.toggle('mircad-from-rule', this.following);
	}
}
