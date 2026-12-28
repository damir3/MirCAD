import { button, element, iconOptions, input, select } from './dom';
import { controlExpression } from './featureParameters';
import { bendReliefIcons, cornerReliefIcons, mircadIcons, sheetCornerIcons } from './icons';
import { defaultMaterialValue, materialOptions, materialValue, pickedMaterial, presetOption } from './materialPicker';
import { materialPresetById, presetMaterial } from './materials';
import type { Feature } from './project';
import {
	defaultSheetMaterial, defaultSheetRule, isSheetMetalFeature, resolveSheetRule, setSheetMaterial, sheetRuleError, sheetRuleFields, sheetRuleSummary, withSheetRule,
	reliefNames, sheetCornerNames, type SheetRule,
} from './sheetRule';
import type { WorkspaceBindings } from './workspaceBindings';

type Workspace = Pick<WorkspaceBindings, 'documents' | 'featureValueControls' | 'fieldNumber'>;

/** Numbers that the popup beside the model can show, in the place of those an operation takes from the rule. */
const popupFields = ['sheet-rule-thickness', 'sheet-rule-radius'] as const;
export type RulePopupField = typeof popupFields[number];

/**
 * The fields of the part's sheet metal rule. There is one set of them, which moves to the panel that
 * opens: that of the rule itself, or that of an operation that starts a sheet. There it folds into a line.
 */
export class SheetRuleSection {
	private readonly section = element('sheet-rule-section');
	private readonly toggle = button('sheet-rule-toggle');
	private readonly moreToggle = button('sheet-rule-more-toggle');
	private readonly material = select('sheet-rule-material');
	private readonly corner = iconOptions('sheet-rule-corner', sheetCornerNames, sheetCornerIcons);
	private readonly cornerRelief = iconOptions('sheet-rule-corner-relief', reliefNames, cornerReliefIcons);
	private readonly bendRelief = iconOptions('sheet-rule-bend-relief', reliefNames, bendReliefIcons);
	private changed: () => void = () => undefined;
	/** The rule as the panel got it, to tell whether it has been edited. */
	private loaded = '';
	/** The rule the fields had last without a mistake in them. */
	private valid = defaultSheetRule();
	private alone = true;
	private unfolded = true;
	private more = false;
	private materialsKey = '';

	constructor(private readonly workspace: Workspace) {
		for (const toggle of [this.toggle, this.moreToggle]) toggle.querySelector('.mircad-rule-chevron')!.innerHTML = mircadIcons.chevronDown;
		this.toggle.onclick = () => {
			this.unfolded = !this.unfolded;
			this.refresh();
		};
		this.moreToggle.onclick = () => {
			this.more = !this.more;
			this.refresh();
		};
		for (const control of [...sheetRuleFields.map(({ id }) => input(id)), this.material]) {
			control.oninput = control.onchange = () => this.refresh();
		}
		for (const control of [this.corner, this.cornerRelief, this.bendRelief]) control.onchange = () => this.refresh();
	}

	/**
	 * Show the part's rule in a panel. `alone`, it is all the panel is about. In the panel of an operation
	 * it starts unfolded only for the first sheet. `changed` tells of every change of the fields.
	 */
	open(form: HTMLFormElement, { alone = false, unfolded = false }: { alone?: boolean; unfolded?: boolean }, changed: () => void): void {
		const { project } = this.workspace.documents;
		this.changed = changed;
		this.alone = alone;
		this.unfolded = unfolded;
		this.more = false;
		form.insertBefore(this.section, form.querySelector('.mircad-inspector-actions'));
		this.section.hidden = false;
		const rule = project.sheetRule ?? defaultSheetRule();
		for (const { id, get } of sheetRuleFields) input(id).value = rule.expressions?.[id] ?? String(get(rule));
		this.corner.value = rule.corner;
		this.cornerRelief.value = rule.cornerRelief.shape;
		this.bendRelief.value = rule.bendRelief.shape;
		this.listMaterials();
		this.material.value = project.sheetRule
			? rule.material === undefined ? defaultMaterialValue : materialValue(rule.material)
			: presetOption(project.materials ?? [], materialPresetById(defaultSheetMaterial)!);
		this.loaded = this.key();
		this.valid = resolveSheetRule(project.sheetRule, this.workspace.documents.parameterValues).rule;
		this.sync();
	}

	/** Take the fields out of a panel that is to be used for something else. */
	close(form: HTMLFormElement): void {
		if (form.contains(this.section)) this.section.hidden = true;
	}

	/** Whether the fields can be seen, and so stand for the values an operation takes from them. */
	get shown(): boolean {
		return this.alone || this.unfolded;
	}

	/** What is wrong with the fields. */
	get error(): string | undefined {
		return sheetRuleError(this.draft());
	}

	/** Whether the panel has a rule to save: an edited one, or the first of the part. */
	get edited(): boolean {
		return !this.workspace.documents.project.sheetRule || this.key() !== this.loaded;
	}

	/** The rule as the fields have it. While one of them has a mistake, the last one without. */
	get rule(): SheetRule {
		const draft = this.draft();
		if (!sheetRuleError(draft)) this.valid = draft;
		return this.valid;
	}

	/** Set a number, as by a drag in the model. */
	set(id: RulePopupField, value: number): void {
		input(id).value = String(value);
		this.refresh();
	}

	/** The numbers that the popup shows, as the fields they stand for are hidden. */
	inPopup(...shown: RulePopupField[]): void {
		for (const id of popupFields) input(id).dataset.popup = shown.includes(id) ? 'on' : 'off';
	}

	sync(): void {
		const { project } = this.workspace.documents;
		this.listMaterials();
		const { shown } = this;
		this.toggle.hidden = this.alone;
		this.toggle.setAttribute('aria-expanded', String(shown));
		this.section.classList.toggle('mircad-rule-alone', this.alone);
		element('sheet-rule-body').hidden = !shown;
		element('sheet-rule-name').textContent = shown ? 'Sheet Metal Rule' : 'Rule';
		const summary = [...this.material.value === defaultMaterialValue ? [] : [this.material.selectedOptions[0]?.textContent], sheetRuleSummary(this.rule)].join(' · ');
		element('sheet-rule-summary').textContent = shown ? '' : summary;
		this.toggle.title = shown ? 'Fold the rule' : `${summary}\nThe sheet metal rule of the part. Click to edit it.`;
		this.moreToggle.hidden = this.alone;
		this.moreToggle.setAttribute('aria-expanded', String(this.more));
		element('sheet-rule-more').hidden = !this.alone && !this.more;
		element('sheet-rule-corner-relief-size-row').hidden = this.cornerRelief.value === 'none';
		element('sheet-rule-bend-relief-size-row').hidden = this.bendRelief.value === 'none';
		element('sheet-rule-shared').hidden = this.alone || !project.features.some(isSheetMetalFeature);
	}

	/**
	 * Take the fields over into the part, in an undo step of the caller, before it adds an operation.
	 * Returns whether that changes the operations there are.
	 */
	save(): boolean {
		if (!this.edited) return false;
		const { project, parameterValues } = this.workspace.documents;
		const built = () => JSON.stringify(project.features.map((feature: Feature) => withSheetRule(feature, project.sheetRule, parameterValues)));
		const before = built();
		const picked = pickedMaterial(this.material.value);
		let material: number | undefined;
		if (typeof picked === 'object') {
			const materials = [...project.materials ?? []];
			material = presetMaterial(materials, picked).id;
			project.materials = materials;
		} else material = picked;
		const { expressions, ...rule } = this.draft();
		const old = project.sheetRule?.material;
		project.sheetRule = { ...rule, ...(old === undefined ? {} : { material: old }), ...(expressions ? { expressions } : {}) };
		setSheetMaterial(project, material);
		return built() !== before;
	}

	private refresh(): void {
		this.sync();
		this.changed();
		this.workspace.featureValueControls.refresh();
	}

	/** The rule by its fields, without its material. */
	private draft(): SheetRule {
		const rule = defaultSheetRule();
		const expressions: Record<string, string> = {};
		// A relief that is off does not show its size, which then must not stop the rule from being saved.
		const unused = [...this.cornerRelief.value === 'none' ? ['sheet-rule-corner-relief-size'] : [], ...this.bendRelief.value === 'none' ? ['sheet-rule-bend-relief-size'] : []];
		for (const { id, set } of sheetRuleFields) {
			if (unused.includes(id)) continue;
			const expression = controlExpression(input(id));
			if (expression) expressions[id] = expression;
			set(rule, this.workspace.fieldNumber(input(id)));
		}
		rule.corner = this.corner.value;
		rule.cornerRelief.shape = this.cornerRelief.value;
		rule.bendRelief.shape = this.bendRelief.value;
		return Object.keys(expressions).length ? { ...rule, expressions } : rule;
	}

	/** What the fields say, as it was typed. */
	private key(): string {
		return JSON.stringify([...sheetRuleFields.map(({ id }) => input(id).value), this.material.value, this.corner.value, this.cornerRelief.value, this.bendRelief.value]);
	}

	/** Keep the list up with the document's materials, which the Materials dialog can change meanwhile. */
	private listMaterials(): void {
		const materials = this.workspace.documents.project.materials ?? [];
		const key = JSON.stringify(materials);
		if (key === this.materialsKey) return;
		this.materialsKey = key;
		const { value } = this.material;
		this.material.replaceChildren(...materialOptions(materials));
		this.material.value = value;
		if (this.material.selectedIndex < 0) this.material.value = defaultMaterialValue;
	}
}
