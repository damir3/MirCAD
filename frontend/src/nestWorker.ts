import { nest, type NestInput } from './nesting';

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = ({ data }: MessageEvent<NestInput>) => scope.postMessage(nest(data));
