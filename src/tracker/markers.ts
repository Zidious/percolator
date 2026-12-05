/**
 * The hidden HTML markers Percolator puts in what it posts on the tracker, so a resume finds an earlier
 * attempt's comment, issue, review or release instead of posting it twice. Their text must not change.
 */

/** Starts every approval gate comment; intake leaves such comments out of the ticket. */
export const GATE_MARKER = '<!-- percolator:gate';
/** Starts the legacy local-decision notes (nothing writes them any more; old comments still carry them). */
export const DECISION_MARKER = '<!-- percolator:decision';

export const gateMarker = (runId: string, stepId: string): string => `${GATE_MARKER} run=${runId} step=${stepId} -->`;
export const exitMarker = (runId: string, stepId: string): string => `<!-- percolator:exit run=${runId} step=${stepId} -->`;
export const issueMarker = (runId: string, n: string): string => `<!-- percolator:issue run=${runId} n=${n} -->`;
export const releaseMarker = (runId: string): string => `<!-- percolator:release run=${runId} -->`;
export const reviewMarker = (runId: string): string => `<!-- percolator:review run=${runId} -->`;
/** Ends perc's one reply refusing an approver's unreadable `/percolator fix` comment `<id>`. */
export const refusedMarker = (commentId: number): string => `<!-- percolator:refused comment=${commentId} -->`;
/** Ends the reply perc posts on a PR for item `<itemId>` of run `<runId>`. */
export const replyMarker = (runId: string, itemId: string): string => `<!-- percolator:reply run=${runId} item=${itemId} -->`;
export const stackMarker = (runId: string, k: number, n: number): string => `<!-- percolator:stack run=${runId} k=${k} n=${n} -->`;
export const stackClosedMarker = (runId: string, pr: number, round = 0): string =>
  `<!-- percolator:stack-closed run=${runId} pr=${pr}${round > 0 ? ` round=${round}` : ''} -->`;
