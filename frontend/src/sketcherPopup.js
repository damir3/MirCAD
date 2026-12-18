// Keep SketchDocument and its solver types outside the MirCAD TypeScript project.
// ToolPopup only reads the parameter map when evaluating dimension expressions.
import { ToolPopup } from '../../vendor/svg-sketcher/src/ui/tool-popup';

export function createDimensionPopup(fields, getParameterValuesMap) {
	return new ToolPopup({
		sketch: { getParameterValuesMap },
		fields: fields.map(field => ({
			...field, type: 'dimension', lockable: true, placeholder: '—',
		})),
		onKeyDown: event => event.isComposing || event.repeat && (event.key === 'Enter' || event.key === 'Escape'),
	});
}
