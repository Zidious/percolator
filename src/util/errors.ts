/** A mistake in how perc was called: the CLI prints the message with its usage and exits 2. Subclass it for new ones. */
export class UsageError extends Error {}

/** What a tool printed, as one line for an error message (errors are one line). */
export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
