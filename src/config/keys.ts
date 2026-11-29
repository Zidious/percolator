import type { z } from 'zod';
import { UsageError } from '../util/errors.ts';
import { ProfileSchema, STAGES, UserConfigSchema } from './schema.ts';

// zod 4's internal definition, read only as far as the walk needs
type Def = {
  type: string;
  innerType?: z.ZodType;
  getter?: () => z.ZodType;
  in?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  keyType?: z.ZodType;
  valueType?: z.ZodType;
  element?: z.ZodType;
  options?: z.ZodType[];
  left?: z.ZodType;
  right?: z.ZodType;
  entries?: Record<string, string>;
};
const defOf = (s: z.ZodType): Def => (s as unknown as { _zod: { def: Def } })._zod.def;

const WRAPPERS = new Set(['optional', 'nullable', 'default', 'prefault', 'readonly', 'catch']);

/** `s` without its wrappers, and the first description met while unwrapping. */
function unwrap(s: z.ZodType): { schema: z.ZodType; help: string | undefined } {
  let help: string | undefined;
  for (;;) {
    help ??= s.description;
    const def = defOf(s);
    if (WRAPPERS.has(def.type)) s = def.innerType!;
    else if (def.type === 'lazy') s = def.getter!();
    else if (def.type === 'pipe') s = def.in!;
    else return { schema: s, help };
  }
}

/** The help of the schema node at `segs` under `s`, or null when `segs` is not a path in it. */
function walk(s: z.ZodType, segs: string[]): { help: string | undefined } | null {
  const { schema, help } = unwrap(s);
  if (segs.length === 0) return { help };
  const [seg, ...rest] = segs as [string, ...string[]];
  if (seg === '') return null;
  const def = defOf(schema);
  switch (def.type) {
    case 'object': {
      const child = Object.hasOwn(def.shape!, seg) ? def.shape![seg] : undefined;
      return child === undefined ? null : walk(child, rest);
    }
    case 'record': {
      const key = unwrap(def.keyType!).schema;
      const entries = defOf(key).type === 'enum' ? defOf(key).entries : undefined;
      if (entries !== undefined && !Object.values(entries).includes(seg)) return null;
      return walk(def.valueType!, rest);
    }
    case 'array':
      return /^\d+$/.test(seg) ? walk(def.element!, rest) : null;
    case 'union':
      for (const option of def.options!) {
        const found = walk(option, segs);
        if (found !== null) return found;
      }
      return null;
    case 'intersection':
      return walk(def.left!, segs) ?? walk(def.right!, segs);
    default:
      return null;
  }
}

function lookup(key: string): { help: string | undefined } | null {
  if (key === '') return null;
  const segs = key.split('.');
  return walk(segs[0] === 'grounds' ? UserConfigSchema : ProfileSchema, segs);
}

/** Whether `key` is a path in a profile (or, from `grounds.`, in the config's grounds). */
export function isConfigKey(key: string): boolean {
  return lookup(key) !== null;
}

/** The schema's description of `key`, if it has one. */
export function keyHelp(key: string): string | undefined {
  return lookup(key)?.help;
}

/**
 * Feature's nodes and core-stage bindings in their top-level form: `pipelines.feature.bindings.review` → `bindings.review`.
 * A stage feature adds itself has no top-level form, so its key stays.
 */
export function normalizeKey(key: string): string {
  const m = /^pipelines\.feature\.(bindings|nodes)(?:\.([^.]+))?(?=\.|$)/.exec(key);
  if (m === null) return key;
  if (m[1] === 'bindings' && m[2] !== undefined && !(STAGES as readonly string[]).includes(m[2])) return key;
  return key.slice('pipelines.feature.'.length);
}

/** Throws a UsageError unless `key` is a config key that does not start with `-`. */
export function checkConfigKey(key: string): void {
  if (key.startsWith('-')) throw new UsageError(`config key "${key}" must not start with "-"`);
  if (!isConfigKey(key)) {
    throw new UsageError(
      `unknown config key "${key}"; keys are paths in a profile, such as bindings.review.max_rounds, pipelines.<name>.stages or tracker.approvers`,
    );
  }
}
