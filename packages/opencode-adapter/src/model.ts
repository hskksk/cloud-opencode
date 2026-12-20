import { OpenCodeAdapterError } from './errors.js';

export interface OpenCodeModelRef {
  readonly providerID: string;
  readonly id: string;
  readonly variant?: string;
}

export type OpenCodeModelInput = string | OpenCodeModelRef;

/**
 * Parses the public `provider/model` notation into the OpenCode V2 Model.Ref shape.
 * A pre-built Model.Ref is validated and returned without inventing defaults.
 */
export function parseModelRef(input: OpenCodeModelInput): OpenCodeModelRef {
  if (typeof input === 'string') {
    const parts = input.split('/');
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
      throw new OpenCodeAdapterError(
        'OPENCODE_INVALID_MODEL',
        `Invalid OpenCode model reference: ${JSON.stringify(input)}`,
        { details: { model: input } },
      );
    }
    return { providerID: parts[0]!, id: parts[1]! };
  }

  if (
    input === null ||
    typeof input !== 'object' ||
    typeof input.providerID !== 'string' ||
    input.providerID.length === 0 ||
    typeof input.id !== 'string' ||
    input.id.length === 0 ||
    (input.variant !== undefined && (typeof input.variant !== 'string' || input.variant === ''))
  ) {
    throw new OpenCodeAdapterError('OPENCODE_INVALID_MODEL', 'Invalid OpenCode Model.Ref');
  }

  if (input.providerID.includes('/') || input.id.includes('/')) {
    throw new OpenCodeAdapterError(
      'OPENCODE_INVALID_MODEL',
      'Model providerID and id cannot contain /',
    );
  }

  return input.variant === undefined
    ? { providerID: input.providerID, id: input.id }
    : { providerID: input.providerID, id: input.id, variant: input.variant };
}

export function formatModelRef(model: OpenCodeModelRef): string {
  return `${model.providerID}/${model.id}`;
}

export function sameModelRef(
  left: OpenCodeModelRef,
  right: OpenCodeModelRef,
  options: { readonly matchVariant?: boolean } = {},
): boolean {
  if (left.providerID !== right.providerID || left.id !== right.id) {
    return false;
  }
  if (options.matchVariant && left.variant !== undefined && right.variant !== undefined) {
    return left.variant === right.variant;
  }
  return true;
}
