// Reading values out of the environment, the service's rule for each kind,
// in one place: the service's config and the call clients read the same
// variables the same way. Pure, with no imports, so the call clients load it
// without the SDK built.

export type Env = Record<string, string | undefined>;

/** The service's default `THINK_BUDGET_MS`: model, gate and retry for one turn. */
export const DEFAULT_THINK_BUDGET_MS = 2500;

/** The value trimmed, or undefined when it is unset or blank. */
export function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** `1` or `true`, `0` or `false`; unset is the fallback, and anything else is refused. */
export function flag(value: string | undefined, fallback: boolean, name: string): boolean {
  const raw = text(value);
  if (raw === undefined) return fallback;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new Error(`${name} must be 1 or 0, got "${raw}".`);
}

/** A whole number, 0 or more; unset is the fallback, and anything else is refused. */
export function integer(value: string | undefined, fallback: number, name: string, what = "a whole number of milliseconds"): number {
  const raw = text(value);
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`${name} must be ${what}, got "${raw}".`);
  return parsed;
}

/** A whole number, 1 or more. */
export function positive(value: string | undefined, fallback: number, name: string): number {
  const parsed = integer(value, fallback, name, "a whole number, at least 1");
  if (parsed < 1) throw new Error(`${name} must be a whole number, at least 1, got "${parsed}".`);
  return parsed;
}

/** `THINK_BUDGET_MS` as the service reads it. */
export function thinkBudgetMs(env: Env): number {
  return integer(env.THINK_BUDGET_MS, DEFAULT_THINK_BUDGET_MS, "THINK_BUDGET_MS");
}
