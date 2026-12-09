import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layerBranch, parseLayersMd } from '../../src/stack/layers.ts';

test('each ## section is a layer, in order, with its criteria; none is groundwork', () => {
  const md = [
    '# Layers',
    '',
    '## Add the parser',
    'Criteria: 1, 3',
    '',
    'Parses the file; nothing calls it yet.',
    '',
    '## Rename the helper',
    'Criteria: none',
    'Groundwork.',
  ].join('\n');
  assert.deepEqual(parseLayersMd(md), {
    layers: [
      { title: 'Add the parser', criteria: [1, 3], body: 'Parses the file; nothing calls it yet.' },
      { title: 'Rename the helper', criteria: [], body: 'Groundwork.' },
    ],
  });
});

test('a layer without a Criteria: line is named, with what to do', () => {
  const md = '## One\nCriteria: 1\n\n## Two\nNo criteria here.\n';
  assert.deepEqual(parseLayersMd(md), {
    error: 'layer 2 "Two" in layers.md has no "Criteria:" line; add the acceptance criteria it delivers (or none) and resume',
  });
});

test('a layer without a title is named by its number', () => {
  assert.deepEqual(parseLayersMd('## One\nCriteria: 1\n\n## \nCriteria: 2\n'), {
    error: 'layer 2 in layers.md has no title; write one after "## " and resume',
  });
});

test('a Criteria: line that is neither numbers nor none is named, with what to do', () => {
  assert.deepEqual(parseLayersMd('## One\nCriteria: the parser\n'), {
    error: 'layer 1 "One" in layers.md has "Criteria: the parser"; list the acceptance criteria by number (1, 3) or write none, and resume',
  });
});

test('a criterion 0 is refused: acceptance criteria are numbered from 1', () => {
  assert.deepEqual(parseLayersMd('## One\nCriteria: none\n\n## Two\nCriteria: 0, 2\n'), {
    error: 'layer 2 "Two" in layers.md has "Criteria: 0, 2"; acceptance criteria are numbered from 1, so fix the numbers and resume',
  });
});

test('a criterion listed twice in a layer is refused', () => {
  assert.deepEqual(parseLayersMd('## One\nCriteria: 1, 3, 1\n'), {
    error: 'layer 1 "One" in layers.md lists criterion 1 twice in "Criteria: 1, 3, 1"; list each criterion once and resume',
  });
});

test('a title an earlier layer already used is refused, naming both layers', () => {
  assert.deepEqual(parseLayersMd('## One\nCriteria: 1\n\n## Two\nCriteria: none\n\n## One\nCriteria: 2\n'), {
    error: 'layer 3 in layers.md has the title "One" that layer 1 already uses; give each layer its own title and resume',
  });
});

test('a criterion that two layers name is refused, naming both layers', () => {
  assert.deepEqual(parseLayersMd('## One\nCriteria: 1, 2\n\n## Two\nCriteria: 3, 2\n'), {
    error: 'layer 2 "Two" in layers.md names criterion 2, which layer 1 already names; name each criterion in one layer only, the one where it starts to hold, and resume',
  });
});

test('empty text has no layers', () => {
  assert.deepEqual(parseLayersMd(''), { layers: [] });
});

test('a layer branch is the run id with the layer number', () => {
  assert.equal(layerBranch('t1-abc', 2), 'percolator/t1-abc-l2');
});
