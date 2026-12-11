import { FrameworkInvariantError } from './errors';

export const required = <T>(value: T | null | undefined, field: string): T => {
  if (value === null || value === undefined) throw new FrameworkInvariantError(field);
  return value;
};
