export interface Override {
  /** SHA-256 hex of the upstream description the override replaces. */
  upstreamSha256: string;
  text: string;
}
export interface ParameterOverride {
  path: string;
  method: string;
  name: string;
  in: string;
  /** SHA-256 hex of the upstream description the override replaces. */
  upstreamSha256: string;
  description: string;
}
export const OVERRIDES: Record<string, Override>;
export const PARAMETER_OVERRIDES: ParameterOverride[];
export const RULES: [RegExp, string][];
export const UNPUBLISHABLE: RegExp[];
export function setPointer(doc: unknown, pointer: string, value: string): void;
export function applyOverride(doc: unknown, pointer: string, override: Override): void;
export function setParameterDescription(doc: unknown, override: ParameterOverride): void;
export function sanitizeDocument<T>(doc: T): T;
export function findUnpublishable(doc: unknown): string[];
