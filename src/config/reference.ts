import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  GroundSpecSchema,
  GuardSchema,
  MappingSchema,
  NodeDefSchema,
  PipelineInputSchema,
  PipelineSchema,
  ProfileSchema,
  RulesSchema,
  StackSchema,
  TriggerSchema,
  UserConfigSchema,
} from './schema.ts';

type JsonNode = Record<string, unknown>;

/** The config objects that get a section of their own, in reading order. */
const SECTIONS: [title: string, schema: z.ZodType][] = [
  ['Profile', ProfileSchema],
  ['Pipeline', PipelineSchema],
  ['Node', NodeDefSchema],
  ['Guard', GuardSchema],
  ['Trigger', TriggerSchema],
  ['Stack', StackSchema],
  ['Input', PipelineInputSchema],
  ['Rules', RulesSchema],
  ['Mapping', MappingSchema],
  ['Ground', GroundSpecSchema],
];

const isObject = (v: unknown): v is JsonNode => typeof v === 'object' && v !== null && !Array.isArray(v);

const branches = (n: JsonNode): JsonNode[] =>
  [n['anyOf'], n['oneOf']].flatMap((b) => (Array.isArray(b) ? b.filter(isObject) : []));

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const toJson = (schema: z.ZodType): JsonNode => z.toJSONSchema(schema, { io: 'input' }) as JsonNode;

/** A node's shape: its JSON without its own description and schema keys, every $ref alike (a recursive schema refers to itself differently on its own and inside the config). */
function shape(n: JsonNode): string {
  const { description: _d, $schema: _s, $defs: _defs, ...rest } = n;
  return JSON.stringify(rest, (k, v: unknown) => (k === '$ref' ? 'ref' : v));
}

class Reference {
  readonly root: JsonNode;
  readonly sections: { title: string; json: JsonNode; shape: string }[];

  constructor() {
    this.root = toJson(UserConfigSchema);
    this.sections = SECTIONS.map(([title, schema]) => {
      const json = toJson(schema);
      return { title, json, shape: shape(json) };
    });
  }

  /** The node a $ref points at, else the node itself. */
  resolve(n: JsonNode, within: JsonNode): JsonNode {
    const ref = n['$ref'];
    if (typeof ref !== 'string') return n;
    if (ref === '#') return within;
    const id = ref.split('/').pop()!;
    for (const doc of [within, this.root]) {
      const defs = doc['$defs'];
      if (isObject(defs) && isObject(defs[id])) return defs[id];
    }
    return n;
  }

  /** The section a node is the config object of, if any. */
  sectionOf(n: JsonNode, within: JsonNode): string | undefined {
    const s = shape(this.resolve(n, within));
    return this.sections.find((sec) => sec.shape === s)?.title;
  }

  typeOf(n: JsonNode, within: JsonNode): string {
    const section = this.sectionOf(n, within);
    if (section !== undefined) return `[${section}](#${section.toLowerCase()})`;
    const alts = branches(n);
    if (alts.length > 0) return [...new Set(alts.map((b) => this.typeOf(b, within)))].join(' or ');
    if (Array.isArray(n['enum'])) return n['enum'].map((v) => `\`${String(v)}\``).join(' | ');
    if (n['const'] !== undefined) return `\`${String(n['const'])}\``;
    const t = n['type'];
    if (Array.isArray(t)) return t.join(' or ');
    if (t === 'array') return `list of ${isObject(n['items']) ? this.typeOf(n['items'], within) : 'any'}`;
    if (t === 'object') {
      const values = n['additionalProperties'];
      if (!isObject(n['properties']) && isObject(values)) return `map of name → ${this.typeOf(values, within)}`;
      return 'object';
    }
    return typeof t === 'string' ? t : 'any';
  }

  /** The keys of an object (of each of its forms), with the keys of an inline object under a dotted name, and of a list's objects under `name[].`. */
  rows(n: JsonNode, within: JsonNode, prefix: string, out: Map<string, string>): void {
    for (const form of [n, ...branches(n)]) {
      const items = form['items'];
      if (isObject(items) && this.sectionOf(items, within) === undefined)
        this.rows(items, within, `${prefix.slice(0, -1)}[].`, out);
      if (!isObject(form['properties'])) continue;
      for (const [key, child] of Object.entries(form['properties'])) {
        if (!isObject(child)) continue;
        const name = prefix + key;
        const description = cell(String(child['description'] ?? ''));
        if (!out.has(name)) out.set(name, `| \`${name}\` | ${cell(this.typeOf(child, within))} | ${description} |`);
        if (this.sectionOf(child, within) === undefined) this.rows(child, within, `${name}.`, out);
      }
    }
  }

  section(title: string, n: JsonNode): string {
    const lines = new Map<string, string>();
    this.rows(n, n, '', lines);
    return `## ${title}\n\n| Key | Type | Description |\n|---|---|---|\n${[...lines.values()].join('\n')}\n`;
  }

  render(): string {
    return [
      '# Config reference\n\nGenerated from `src/config/schema.ts` by `pnpm schema`; do not edit. [Configuration](../configuration.md) explains how the pieces fit together.\n',
      this.section('Config file', this.root),
      ...this.sections.map((s) => this.section(s.title, s.json)),
    ].join('\n');
  }
}

/** docs/reference/config.md: every config key with its type and description, one section per config object. */
export function configReference(): string {
  return new Reference().render();
}

export async function writeConfigReference(outFile: string): Promise<void> {
  await fs.mkdir(path.dirname(outFile), { recursive: true });
  await fs.writeFile(outFile, configReference(), 'utf8');
}
