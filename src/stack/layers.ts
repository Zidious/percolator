import { splitSections } from '../util/sections.ts';

/** One layer of a stack, from layers.md: `criteria` empty is groundwork, with no behaviour change. */
export type Layer = { title: string; criteria: number[]; body: string };

const CRITERIA = /^[ \t]*Criteria:[ \t]*(.*?)[ \t]*$/im;

/**
 * The layers of a `layers.md`: one `## <title>` section per layer, in order, each with a `Criteria: 1, 3` or
 * `Criteria: none` line; the body is the section without that line. Text before the first section is ignored.
 */
export function parseLayersMd(text: string): { layers: Layer[] } | { error: string } {
  const layers: Layer[] = [];
  for (const [i, s] of splitSections(text).entries()) {
    const k = i + 1;
    if (s.title === '') return { error: `layer ${k} in layers.md has no title; write one after "## " and resume` };
    const same = layers.findIndex((l) => l.title === s.title);
    if (same !== -1) {
      return { error: `layer ${k} in layers.md has the title "${s.title}" that layer ${same + 1} already uses; give each layer its own title and resume` };
    }
    const m = CRITERIA.exec(s.body);
    if (m === null) {
      return {
        error: `layer ${k} "${s.title}" in layers.md has no "Criteria:" line; add the acceptance criteria it delivers (or none) and resume`,
      };
    }
    const value = m[1]!;
    let criteria: number[];
    if (/^none$/i.test(value)) criteria = [];
    else if (/^\d+(?:[ \t]*,[ \t]*\d+)*$/.test(value)) criteria = value.split(',').map((c) => Number(c.trim()));
    else {
      return {
        error: `layer ${k} "${s.title}" in layers.md has "Criteria: ${value}"; list the acceptance criteria by number (1, 3) or write none, and resume`,
      };
    }
    if (criteria.includes(0)) {
      return { error: `layer ${k} "${s.title}" in layers.md has "Criteria: ${value}"; acceptance criteria are numbered from 1, so fix the numbers and resume` };
    }
    const twice = criteria.find((c, i) => criteria.indexOf(c) !== i);
    if (twice !== undefined) {
      return { error: `layer ${k} "${s.title}" in layers.md lists criterion ${twice} twice in "Criteria: ${value}"; list each criterion once and resume` };
    }
    for (const c of criteria) {
      const earlier = layers.findIndex((l) => l.criteria.includes(c));
      if (earlier !== -1) {
        return {
          error: `layer ${k} "${s.title}" in layers.md names criterion ${c}, which layer ${earlier + 1} already names; name each criterion in one layer only, the one where it starts to hold, and resume`,
        };
      }
    }
    const body = (s.body.slice(0, m.index) + s.body.slice(m.index + m[0].length)).trim();
    layers.push({ title: s.title, criteria, body });
  }
  return { layers };
}

/** The branch of layer `k` (from 1) of run `runId`'s stack. */
export const layerBranch = (runId: string, k: number): string => `percolator/${runId}-l${k}`;
