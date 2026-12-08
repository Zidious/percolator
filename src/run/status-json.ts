import type { StepRecord } from '../engine/state.ts';
import type { PendingEvent } from '../stack/file.ts';
import type { RunGraphLoop, RunGraphStep } from './graph-file.ts';
import type { RunTrigger } from './meta.ts';

// The `perc status --json` contract; its only readers are herdr/mods/percolator/status.js and model.js.

export type AttentionKind = 'gate' | 'gate-findings' | 'cap' | 'paused' | 'questions' | 'findings' | 'failed' | 'stalled' | 'agent';
export type Action = 'approve' | 'pick' | 'reject' | 'grant' | 'resume' | 'answer' | 'clean' | 'open-pane' | 'run-again';
export type ReviewItem = { step: string; key: string; path: string };
/**
 * One item of what a run asks: its text and label (its tag dropped); a finding's tag and whether it starts ticked (gate,
 * cap); a question's recommendation; a gate item's PR fields, and its reply drafts with the reply its tick state gives
 * (`text`, `post`).
 */
export type AskedItemJson = {
  text: string;
  label: string;
  tag?: 'agree' | 'disagree' | 'owner';
  recommendation?: string;
  ticked?: boolean;
  author?: string;
  link?: string;
  location?: string;
  reply?: { fixed?: string; declined?: string; text?: string; post: boolean };
};
/** An output to read beside the items: run-relative (posix) `path` and absolute `file`; `missing` when no step wrote it (`path` is then `<key>.md`). */
export type TabJson = { label: string; path: string; file: string } | { label: string; path: string; missing: true };
/** What a run asks, item by item (`perc answer <id>` numbers them from 1), with the outputs to read beside them. */
export type AskedJson = {
  step: string;
  stage?: string;
  attempt: number;
  items: AskedItemJson[];
  tabs: TabJson[];
  /**
   * gate-findings only: what ticked items mean; with ticked: forward, what a note means (back: it sends the whole answer
   * back); and the stage they go back to (ticked: back, or noted: back)
   */
  ticked?: 'back' | 'forward';
  noted?: 'back' | 'forward';
  backTo?: string;
};
export type AttentionJson = {
  kind: AttentionKind;
  since: string;
  message: string;
  detail?: string;
  commentUrl?: string;
  review?: ReviewItem[];
  actions: Action[];
  commands?: string[];
  terminal?: string;
  agentState?: string;
  /** paused only: the agent's saved screen (an absolute path) when the pause reason names it; `detail` keeps it in its text */
  transcript?: string;
  /** a pick-pipeline gate only: the pipelines `pick` may name (`perc approve <id> --pipeline <name>`) */
  choices?: string[];
  /** questions, findings, gate-findings, and a gate with `show` (no items): what the run asks, and what to read beside it */
  asked?: AskedJson;
};
export type StepJson = RunGraphStep & {
  status: 'pending' | 'running' | 'waiting' | StepRecord['status'];
  attempts: number;
  /** skipped only: why the step's guard did not hold */
  skipReason?: string;
  startedAt?: string;
  endedAt?: string;
  outputs: Record<string, string>;
};
/** A fix: `ticked` is how many items the owner ticked (a noted item is ticked). */
export type DecisionJson = { decision: 'approve' | 'reject'; by?: string } | { decision: 'fix'; ticked: number; by?: string };
/** A sub-agent of a Claude session (none listed yet); `unfinished` when its attempt ended before its session marked it finished. */
export type SubagentJson = {
  id: string;
  name: string;
  type: string;
  depth: number;
  status: 'running' | 'done' | 'unfinished';
  startedAt?: string;
  endedAt?: string;
  log: string;
};
/** The Claude session of an attempt: its latest launch, its log (null when Claude wrote none), the ids launched before it there, oldest first. */
export type SessionJson = { id: string; log: string | null; earlier: string[]; subagents: SubagentJson[] };
export type AttemptJson = {
  kind: 'attempt';
  step: string;
  attempt: number;
  /** `running` or `waiting` only on the live entry, which is always last */
  status: Exclude<StepJson['status'], 'pending'>;
  startedAt?: string;
  /** absent on the live entry */
  endedAt?: string;
  outputs: Record<string, string>;
  /** gate attempts only: a fix as its decision.json says, else pass is approve, fail is reject */
  decision?: DecisionJson;
  /** an attempt that launched a claude agent only (its `sessions.json`; the live entry's from its terminal's `percolator.session` label) */
  session?: SessionJson;
};
export type CapJson = { kind: 'cap'; loop: string; from: string; to: string; max: number; at: string };
export type TimelineJson = AttemptJson | CapJson;
export type LoopJson = RunGraphLoop & { round: number };
export type TicketJson = { ref: string; number: number; title?: string; url?: string };
/** A run this one started (route or fan-out child); `slice` only on a fan-out child. */
export type ChildJson = {
  id: string;
  pipeline: string;
  status: RunStatusJson['status'] | 'pending';
  slice?: { index: number; title: string };
  /** a PR's run of a stack: its 1-based part, how many parts, its stack.md title */
  part?: { k: number; n: number; title: string };
};
export type StackPrJson = {
  k: number;
  title: string;
  run: string;
  branch: string;
  base: string;
  number: number | null;
  url: string | null;
  state: 'pending' | 'draft' | 'ready' | 'merged' | 'closed';
};
/** A stacking parent's stack (`stack.json`, `stack-seen.json`; no network); `pending` is what the watcher saw waiting to start a run. */
export type StackJson = {
  base: string;
  followed: boolean;
  reason: string | null;
  prs: StackPrJson[];
  pending: PendingEvent[];
  seenAt: string | null;
  asking: { k: number; commentUrl: string | null } | null;
};
/** The run's cards as it last set or read them (`board.json`; no network), and its board warnings, each as `<event>: <warning>`, in event order
 * (started, waiting, pr_opened, merged); a clean started, or a gate deciding its wait, clears waiting's except the lost-marks one. An unreadable
 * board.json is one warning without an event. */
export type BoardJson = { boards: { title: string; url: string; column: string | null }[]; warnings: string[] };
export type RunStatusJson =
  | {
      id: string;
      /** the pipeline the run was started on (`feature` for a run from before pipelines) */
      pipeline: string;
      /** the `--input` values the run was started with */
      inputs: Record<string, string>;
      /** the profile the run was started with */
      profile: string;
      /** the config file the run was started with, null when it is perc's default (`~/.percolator/config.yaml`) */
      config: string | null;
      /** null on a ticketless run */
      ticket: TicketJson | null;
      /** the run that started this one, else null */
      parent: string | null;
      /** fan-out slices by index (pending until started), then listed runs whose parent is this run, in listing order */
      children: ChildJson[];
      /** the issues the run's exit opened, from its latest `issue_urls` output */
      opened: { ref: string; url: string }[];
      repo: string;
      branch: string;
      worktree: string;
      createdAt: string;
      status: 'running' | 'waiting' | 'paused' | 'failed' | 'completed';
      /** the step the run is at; before any step has run, its first step; absent once completed */
      currentStep?: string;
      driver: { alive: boolean | null; terminal: string; space?: string; shown: boolean };
      attention?: AttentionJson;
      steps: StepJson[];
      loops: LoopJson[];
      /** every attempt in execution order, oldest first; the live attempt (if any) is last */
      timeline: TimelineJson[];
      terminals: Record<string, string>;
      pr: { url: string } | null;
      graph: 'full' | 'history';
      /** the `perc watch` trigger that started the run, null on a manual run (or one from before triggers were recorded) */
      trigger: RunTrigger | null;
      /** the comment the run's exit posted, from its latest `comment_url` output */
      comment: { url: string } | null;
      /** the stack of a stacking parent (its PRs, their states, what waits), else null */
      stack: StackJson | null;
      /** the cards on the ticket's project boards and the board warnings (`board.json`), null when the run has none */
      board: BoardJson | null;
    }
  | { id: string; status: 'unreadable'; error: string };
/** A repo `perc watch` watches: the pipelines picked in it (null: every pipeline with triggers), and its last poll. */
export type WatchedRepoJson = { dir: string; pipelines: string[] | null; polledAt?: string; error?: string };
/** Whether `perc watch` runs (same host, live pid, fresh heartbeat), since when and how often (only while alive), and the repos it watches. */
export type WatcherJson = { alive: boolean; since?: string; intervalS?: number; repos: WatchedRepoJson[] };
export type StatusJson = { schema: 4; runs: RunStatusJson[]; watcher: WatcherJson };
