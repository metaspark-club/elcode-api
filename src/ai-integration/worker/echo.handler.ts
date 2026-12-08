import { checkOutputSchema, invalidResult, property } from './operation-contract.js';
import type { Json } from '../input-hash.js';
import { acceptProposal } from './operation-handler.js';
import type { OperationHandler } from './operation-handler.js';

/** `system.echo`: the pipeline's own test operation. The output must repeat the input message. */
export const echoHandler: OperationHandler = {
  types: ['system.echo'],
  buildInput: (_operation, snapshot) => ({ input: snapshot.input, context: undefined }),
  validate(result, request) {
    const schema = checkOutputSchema(result);
    if (schema) return schema;
    if (property(request.input, 'message') !== property(result.output, 'message'))
      return invalidResult(
        'invalid_content',
        [{ path: '/message', message: 'must equal the input message', keyword: 'semantic' }],
        result.output,
      );
    return { valid: true, output: result.output as Json, provenance: result.provenance };
  },
  accept: acceptProposal,
};
