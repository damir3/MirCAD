import type { ImportedNativeBody, ImportedStep as NativeStep } from '../../web/pkg/mircad_kernel.js';
import type { ImportedStep, ImportedStepBody } from './modelProtocol';

export function readStepBody(body: ImportedNativeBody): ImportedStepBody {
	const material = body.material();
	return { name: body.name(), record: body.take_record(), ...(material ? { material: JSON.parse(material) } : {}) };
}

/** What the kernel read of a STEP file. Frees it. */
export function takeStep(step: NativeStep): ImportedStep {
	const native = step.take_bodies();
	try {
		const layout = step.layout(), warnings = step.warnings();
		return {
			bodies: native.map(readStepBody),
			...(layout ? { assembly: JSON.parse(layout) as ImportedStep['assembly'] } : {}),
			...(warnings.length ? { warnings } : {}),
		};
	} finally {
		for (const body of native) body.free();
		step.free();
	}
}
