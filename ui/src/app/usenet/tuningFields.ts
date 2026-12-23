// The number fields of a tuning form (the Usenet page's and the Playback page's): one shape, one way they are read and refused.
export interface NumericFieldSpec<Key extends string, Settings> {
  key: Key;
  label: string;
  hint: (defaults: Settings) => string;
  integer: boolean;
  min: number;
  max: number;
  step: number;
}

/** The numbers typed in a form's fields, or why one is refused. */
export function parseNumbers<Key extends string>(
  fields: readonly Pick<NumericFieldSpec<Key, never>, 'key' | 'integer' | 'min' | 'max'>[],
  draft: Record<Key, string>,
): { numbers: Partial<Record<Key, number>>; errors: Partial<Record<Key, string>> } {
  const errors: Partial<Record<Key, string>> = {};
  const numbers: Partial<Record<Key, number>> = {};
  for (const { key, integer, min, max } of fields) {
    const raw = draft[key].trim();
    const num = raw === '' ? Number.NaN : Number(raw);
    if (!Number.isFinite(num)) errors[key] = `Enter a ${integer ? 'whole ' : ''}number from ${min} to ${max}.`;
    else if (integer && !Number.isInteger(num)) errors[key] = `Must be a whole number from ${min} to ${max}.`;
    else if (num < min || num > max) errors[key] = `Must be between ${min} and ${max}.`;
    else numbers[key] = num;
  }
  return { numbers, errors };
}
