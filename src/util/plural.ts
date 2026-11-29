/** A count with its noun, in the singular for one: `1 round`, `2 rounds`. */
export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;
