import type { NodeDef } from '../config/schema.ts';

export type LaunchSpec = {
  model?: string;
  effort?: string;
  pluginDirs: string[];
  addDirs: string[];
  /** The session id perc chooses for the agent (only for adapters with `sessions`). */
  sessionId?: string;
  /** The program for the generic `command` agent. */
  command?: string[];
  message: string;
};

export type AgentAdapter = {
  name: string;
  /** The agent loads skills itself (from plugins); otherwise they are read from SKILL.md files. */
  nativeSkills: boolean;
  /** The agent accepts plugin directories. */
  plugins: boolean;
  /** The agent accepts an effort level. */
  effort: boolean;
  /** The agent accepts a session id perc chooses, so perc can find its log later. */
  sessions: boolean;
  argv(s: LaunchSpec): string[];
  /** Problems with an agent step's config only this agent has rules for; `key` is the offending key under the step. */
  check?(def: NodeDef): { message: string; key?: string }[];
};
