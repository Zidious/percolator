import { nodeExec } from '../util/exec.ts';
import type { Exec } from '../util/exec.ts';

export type IssueComment = { id: number; author: string; body: string; createdAt: string; url: string };
export type Issue = {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  author: string;
  comments: IssueComment[];
  labels: string[];
};
export type IssueHit = { number: number; url: string; body: string };
export type PrReview = { body: string; url: string };
export type AdvisoryFork = { fullName: string; cloneUrl: string };
export type IssueRef = { number: number; url: string };
export type PrState = 'OPEN' | 'CLOSED' | 'MERGED';
export type PrView = {
  number: number; url: string; state: PrState; isDraft: boolean; baseRefName: string; headRefName: string; headRefOid: string;
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
};
export type PrRef = { number: number; url: string; author: string };
/** `attempt` counts re-runs of the same run (1 for the first). */
/** `headSha`: the commit the run checked, when gh says */
export type FailedRun = { databaseId: number; attempt: number; url: string; workflowName: string; headSha?: string };
export type BoardOption = { id: string; name: string };
/** A single-select field; `options` in board order. */
export type BoardField = { id: string; name: string; options: BoardOption[] };
/** The issue's item on one open board: its single-select fields and, by field id, the option id it holds. */
export type BoardCard = { itemId: string; project: { id: string; title: string; url: string }; fields: BoardField[]; values: Record<string, string> };
/**
 * `cards`: the issue's items it could read. `complete`: false when an item was left out because the token could not read
 * it, or the page limit cut the read short, so the issue may be on boards `cards` lacks. `hidden`: the boards of items left
 * out because they are archived or the board is closed; either can come back.
 */
export type BoardRead = { cards: BoardCard[]; complete: boolean; hidden: string[] };

export interface Gh {
  issue(repo: string, n: number): Promise<Issue>;
  /** Returns the new comment's URL. */
  comment(repo: string, n: number, bodyFile: string): Promise<string>;
  /** PATCHes a comment's body from a file; returns the server's `updated_at`. */
  editComment(repo: string, id: number, bodyFile: string): Promise<string>;
  /** Deletes a comment; false when it was already gone (HTTP 404). */
  deleteComment(repo: string, id: number): Promise<boolean>;
  user(): Promise<string>;
  findPr(repo: string, head: string): Promise<{ number: number; url: string } | undefined>;
  /** Returns the new PR's URL; `draft` opens it as a draft. */
  createPr(repo: string, o: { base: string; head: string; title: string; bodyFile: string; draft?: boolean }): Promise<string>;
  editPr(repo: string, n: number, bodyFile: string): Promise<void>;
  /** The PR in any state (unlike `findPr`, which lists open ones only). */
  prView(repo: string, n: number): Promise<PrView>;
  /** Marks a draft PR ready for review. */
  readyPr(repo: string, n: number): Promise<void>;
  /** Changes the PR's base branch. */
  retargetPr(repo: string, n: number, base: string): Promise<void>;
  /** Closes the PR (without merging) leaving `comment` on it. */
  closePr(repo: string, n: number, comment: string): Promise<void>;
  /** Returns the new issue's URL. */
  createIssue(repo: string, o: { title: string; bodyFile: string }): Promise<string>;
  /**
   * The latest issues (any state, newest first, up to 50) the gh user opened. A plain list, not a search:
   * GitHub's search index lags behind a just-created issue, and would read `percolator:` as a qualifier.
   */
  myIssues(repo: string): Promise<IssueHit[]>;
  /** The first comment on issue `n` whose body includes `marker`. */
  findComment(repo: string, n: number, marker: string): Promise<IssueComment | undefined>;
  /** The release with that tag (its URL and notes), or undefined when there is none. */
  release(repo: string, tag: string): Promise<{ url: string; body: string } | undefined>;
  /** Returns the new release's URL. */
  createRelease(repo: string, o: { tag: string; target: string; notesFile: string }): Promise<string>;
  prReviews(repo: string, n: number): Promise<PrReview[]>;
  /** Posts an `event=COMMENT` review; returns its URL. */
  postReview(repo: string, n: number, bodyFile: string): Promise<string>;
  /** The inline review comments of PR `n` (replies too), oldest first; `id` is the REST id, `url` ends `#discussion_r<id>`. */
  prReviewComments(repo: string, n: number): Promise<IssueComment[]>;
  /** The conversation comments of PR `n` (not its inline review comments), oldest first; read through the REST issues endpoint, which serves PRs too. */
  prComments(repo: string, n: number): Promise<IssueComment[]>;
  /** Posts a conversation comment on PR `n` (`gh pr comment`); returns its URL. */
  prComment(repo: string, n: number, bodyFile: string): Promise<string>;
  /** The id of the first comment of the review thread holding comment `commentId` (a reply's id too), or undefined when no thread holds it. */
  reviewThreadRoot(repo: string, n: number, commentId: number): Promise<number | undefined>;
  /** Replies on the review thread whose first comment is `commentId` (GitHub refuses a reply to a reply); returns the reply's URL. */
  replyToReviewComment(repo: string, n: number, commentId: number, bodyFile: string): Promise<string>;
  /** Resolves the review thread whose first comment is `commentId`; a resolved one is left alone. */
  resolveReviewThread(repo: string, n: number, commentId: number): Promise<void>;
  /** Creates the temporary private fork of a security advisory. */
  advisoryFork(repo: string, ghsa: string): Promise<AdvisoryFork>;
  /** Open issues carrying `label` (up to 100). */
  listIssues(repo: string, o: { label: string }): Promise<IssueRef[]>;
  /** Open pull requests (up to 100) with their author's login. */
  listPrs(repo: string): Promise<PrRef[]>;
  /** Failed workflow runs on `branch` (up to 20), optionally of one workflow. */
  failedRuns(repo: string, o: { branch: string; workflow?: string }): Promise<FailedRun[]>;
  /**
   * The issue's items on open project boards (closed boards and archived items skipped). Reads at most 20
   * items per page (10 pages), 50 fields and 50 field values per board; each field's `options` come in board order.
   */
  issueBoards(repo: string, n: number): Promise<BoardRead>;
  /** Sets a single-select field of a board item to one of its options. */
  setBoardColumn(repo: string, o: { projectId: string; itemId: string; fieldId: string; optionId: string }): Promise<void>;
}

export class GhError extends Error {
  constructor(sub: string, message: string) {
    super(`gh ${sub} failed: ${message}`);
    this.name = 'GhError';
  }
}

/** The most issues `listIssues` returns; a full list may have more past it. */
export const ISSUE_LIST_LIMIT = 100;
/** How many open PRs `listPrs` lists; a full page may be cut short. */
export const PR_LIST_LIMIT = 100;

const GH_ENV = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' };
const THREADS_QUERY = 'query($owner: String!, $name: String!, $number: Int!, $endCursor: String) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100, after: $endCursor) { nodes { id isResolved comments(first: 100) { nodes { databaseId } } } pageInfo { hasNextPage endCursor } } } } }';
const RESOLVE_MUTATION = 'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }';
export const ISSUE_BOARDS_QUERY = 'query($owner: String!, $name: String!, $number: Int!, $after: String) { repository(owner: $owner, name: $name) { issue(number: $number) { '
  + 'projectItems(first: 20, after: $after) { nodes { id isArchived '
  + 'project { id title url closed fields(first: 50) { nodes { ... on ProjectV2SingleSelectField { id name options { id name } } } } } '
  + 'fieldValues(first: 50) { nodes { ... on ProjectV2ItemFieldSingleSelectValue { optionId field { ... on ProjectV2SingleSelectField { id } } } } } } '
  + 'pageInfo { hasNextPage endCursor } } } } }';
export const SET_COLUMN_MUTATION = 'mutation($project: ID!, $item: ID!, $field: ID!, $option: String!) { updateProjectV2ItemFieldValue(input: { projectId: $project, itemId: $item, fieldId: $field, value: { singleSelectOptionId: $option } }) { projectV2Item { id } } }';
/** The most pages of an issue's project items `issueBoards` reads. */
const BOARD_PAGES = 10;
const GHSA = /^GHSA(-[23456789cfghjmpqrvwx]{4}){3}$/;

/** Refuses anything but a GitHub security advisory id. */
export function checkGhsa(ghsa: string): void {
  if (!GHSA.test(ghsa)) throw new Error(`advisory "${ghsa}" is not a GHSA id (GHSA-xxxx-xxxx-xxxx)`);
}

function noDash(sub: string, what: string, v: string): void {
  if (v.startsWith('-')) throw new Error(`gh ${sub}: ${what} must not start with "-": ${v}`);
}

/** REST id from a comment url's `#issuecomment-<n>`, or 0 when it has none. */
export function commentIdOf(url: string): number {
  return Number(/#issuecomment-(\d+)$/.exec(url)?.[1] ?? 0);
}

export function cliGh(o: { exec?: Exec; bin?: string } = {}): Gh {
  const exec = o.exec ?? nodeExec;
  const bin = o.bin ?? 'gh';

  async function call(sub: string, args: string[]): Promise<string> {
    const r = await exec(bin, args, { env: GH_ENV });
    if (r.code !== 0) throw new GhError(sub, r.stderr.trim().slice(0, 500));
    return r.stdout;
  }

  function parseJson(sub: string, stdout: string): unknown {
    try {
      return JSON.parse(stdout);
    } catch {
      throw new Error(`gh ${sub} returned invalid JSON: ${stdout.trim().slice(0, 200)}`);
    }
  }

  const login = (a: unknown): string => String((a as { login?: unknown } | null | undefined)?.login ?? '');
  const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
  /** The object elements of a JSON array; anything else (null, strings, nested arrays) is dropped. */
  const list = (j: unknown): Record<string, unknown>[] => (Array.isArray(j) ? j.filter(isObj) : []);
  /** A failed board read's reply and the indexes of the items it failed on, when each error is on one project item (path below `projectItems.nodes.<i>`), else undefined. */
  const itemErrorsOnly = (stdout: string): { reply: Record<string, unknown>; failed: Set<number> } | undefined => {
    let j: unknown;
    try {
      j = JSON.parse(stdout);
    } catch {
      return undefined;
    }
    if (!isObj(j) || !isObj(j['data']) || !Array.isArray(j['errors']) || j['errors'].length === 0) return undefined;
    const failed = new Set<number>();
    for (const e of j['errors']) {
      const p = isObj(e) ? e['path'] : undefined;
      if (!Array.isArray(p)) return undefined;
      const at = p.indexOf('projectItems');
      const i = p[at + 2];
      if (at < 0 || p[at + 1] !== 'nodes' || typeof i !== 'number') return undefined;
      failed.add(i);
    }
    return { reply: j, failed };
  };

  /** `gh api` addressing: `--hostname` when the repo names a host, and the owner/repo slug. */
  function apiRepo(sub: string, repo: string): { host: string[]; slug: string } {
    noDash(sub, 'repo', repo);
    const parts = repo.split('/');
    return { host: parts.length === 3 ? ['--hostname', parts[0]!] : [], slug: parts.slice(-2).join('/') };
  }

  async function issue(repo: string, n: number): Promise<Issue> {
    const out = await call('issue view', [
      'issue', 'view', '--repo', repo, '--json', 'number,title,body,url,state,author,comments,labels', '--', String(n),
    ]);
    const j = parseJson('issue view', out) as Record<string, unknown>;
    return {
      number: Number(j['number']),
      title: String(j['title'] ?? ''),
      body: String(j['body'] ?? ''),
      url: String(j['url'] ?? ''),
      state: String(j['state'] ?? ''),
      author: login(j['author']),
      comments: list(j['comments']).map((c) => ({
        id: commentIdOf(String(c['url'] ?? '')),
        author: login(c['author']),
        body: String(c['body'] ?? ''),
        createdAt: String(c['createdAt'] ?? ''),
        url: String(c['url'] ?? ''),
      })),
      labels: list(j['labels']).map((l) => String(l['name'] ?? '')),
    };
  }

  return {
    issue,
    async comment(repo, n, bodyFile) {
      const out = await call('issue comment', ['issue', 'comment', '--repo', repo, '--body-file', bodyFile, '--', String(n)]);
      return out.trim();
    },
    async editComment(repo, id, bodyFile) {
      const { host, slug } = apiRepo('api comment edit', repo);
      const out = await call('api comment edit', [
        'api', ...host, '-X', 'PATCH', `repos/${slug}/issues/comments/${id}`, '-F', `body=@${bodyFile}`, '--jq', '.updated_at',
      ]);
      const at = out.trim();
      if (!at) throw new Error(`gh api comment edit returned no updated_at for comment ${id}`);
      return at;
    },
    async deleteComment(repo, id) {
      const { host, slug } = apiRepo('api comment delete', repo);
      const r = await exec(bin, ['api', ...host, '-X', 'DELETE', `repos/${slug}/issues/comments/${id}`], { env: GH_ENV });
      if (r.code === 0) return true;
      if (/HTTP 404|Not Found/.test(r.stderr)) return false;
      throw new GhError('api comment delete', r.stderr.trim().slice(0, 500));
    },
    async user() {
      return (await call('api user', ['api', 'user', '--jq', '.login'])).trim();
    },
    async findPr(repo, head) {
      noDash('pr list', 'head', head);
      const out = await call('pr list', ['pr', 'list', '--repo', repo, '--head', head, '--state', 'open', '--json', 'number,url']);
      const j = parseJson('pr list', out);
      const first = Array.isArray(j) ? (j[0] as { number?: unknown; url?: unknown } | undefined) : undefined;
      return first ? { number: Number(first.number), url: String(first.url) } : undefined;
    },
    async createPr(repo, p) {
      noDash('pr create', 'base', p.base);
      noDash('pr create', 'head', p.head);
      const out = await call('pr create', [
        'pr', 'create', '--repo', repo, '--base', p.base, '--head', p.head, `--title=${p.title}`, ...(p.draft ? ['--draft'] : []), '--body-file', p.bodyFile,
      ]);
      return out.trim();
    },
    async editPr(repo, n, bodyFile) {
      await call('pr edit', ['pr', 'edit', '--repo', repo, '--body-file', bodyFile, '--', String(n)]);
    },
    async prView(repo, n) {
      const out = await call('pr view', [
        'pr', 'view', '--repo', repo, '--json', 'number,url,state,isDraft,baseRefName,headRefName,headRefOid,mergeable', '--', String(n),
      ]);
      const j = parseJson('pr view', out) as Record<string, unknown>;
      const mergeable = j['mergeable'];
      return {
        number: Number(j['number']),
        url: String(j['url'] ?? ''),
        state: String(j['state']) as PrState,
        isDraft: j['isDraft'] === true,
        baseRefName: String(j['baseRefName'] ?? ''),
        headRefName: String(j['headRefName'] ?? ''),
        headRefOid: String(j['headRefOid'] ?? ''),
        mergeable: mergeable === 'MERGEABLE' || mergeable === 'CONFLICTING' ? mergeable : 'UNKNOWN',
      };
    },
    async readyPr(repo, n) {
      await call('pr ready', ['pr', 'ready', '--repo', repo, '--', String(n)]);
    },
    async retargetPr(repo, n, base) {
      noDash('pr edit', 'base', base);
      await call('pr edit', ['pr', 'edit', '--repo', repo, '--base', base, '--', String(n)]);
    },
    async closePr(repo, n, comment) {
      await call('pr close', ['pr', 'close', '--repo', repo, '--comment', comment, '--', String(n)]);
    },
    async createIssue(repo, p) {
      const out = await call('issue create', ['issue', 'create', '--repo', repo, `--title=${p.title}`, '--body-file', p.bodyFile]);
      return out.trim();
    },
    async myIssues(repo) {
      // 50: enough to hold the issues one exit opens before a crash, the only thing it is read for
      const out = await call('issue list', [
        'issue', 'list', '--repo', repo, '--state', 'all', '--author', '@me', '--json', 'number,url,body', '--limit', '50',
      ]);
      return list(parseJson('issue list', out)).map((i) => ({
        number: Number(i['number']), url: String(i['url'] ?? ''), body: String(i['body'] ?? ''),
      }));
    },
    async findComment(repo, n, marker) {
      return (await issue(repo, n)).comments.find((c) => c.body.includes(marker));
    },
    async release(repo, tag) {
      noDash('release view', 'tag', tag);
      const r = await exec(bin, ['release', 'view', '--repo', repo, '--json', 'url,body', '--', tag], { env: GH_ENV });
      if (r.code !== 0) {
        if (/release not found/i.test(r.stderr)) return undefined;
        throw new GhError('release view', r.stderr.trim().slice(0, 500));
      }
      const j = parseJson('release view', r.stdout) as { url?: unknown; body?: unknown } | null;
      return j?.url ? { url: String(j.url), body: String(j.body ?? '') } : undefined;
    },
    async createRelease(repo, p) {
      noDash('release create', 'tag', p.tag);
      noDash('release create', 'target', p.target);
      const out = await call('release create', [
        'release', 'create', '--repo', repo, '--target', p.target, `--title=${p.tag}`, '--notes-file', p.notesFile, '--', p.tag,
      ]);
      return out.trim();
    },
    async prReviews(repo, n) {
      const { host, slug } = apiRepo('api pr reviews', repo);
      const out = await call('api pr reviews', [
        'api', ...host, '--paginate', `repos/${slug}/pulls/${n}/reviews`, '--jq', '[.[]|{body,url:.html_url}]',
      ]);
      // --paginate runs the jq filter per page: one compact array per line
      const pages = out.split('\n').filter((l) => l.trim() !== '').map((l) => list(parseJson('api pr reviews', l)));
      return pages.flat().map((r) => ({ body: String(r['body'] ?? ''), url: String(r['url'] ?? '') }));
    },
    async postReview(repo, n, bodyFile) {
      const { host, slug } = apiRepo('api pr review', repo);
      const out = await call('api pr review', [
        'api', ...host, '-X', 'POST', `repos/${slug}/pulls/${n}/reviews`, '-f', 'event=COMMENT', '-F', `body=@${bodyFile}`, '--jq', '.html_url',
      ]);
      return out.trim();
    },
    async prReviewComments(repo, n) {
      const { host, slug } = apiRepo('api pr review comments', repo);
      const out = await call('api pr review comments', [
        'api', ...host, '--paginate', `repos/${slug}/pulls/${n}/comments`,
        '--jq', '[.[]|{id,author:.user.login,body,createdAt:.created_at,url:.html_url}]',
      ]);
      const pages = out.split('\n').filter((l) => l.trim() !== '').map((l) => list(parseJson('api pr review comments', l)));
      return pages.flat().map((c) => ({
        id: Number(c['id']), author: String(c['author'] ?? ''), body: String(c['body'] ?? ''),
        createdAt: String(c['createdAt'] ?? ''), url: String(c['url'] ?? ''),
      }));
    },
    async prComments(repo, n) {
      const { host, slug } = apiRepo('api pr comments', repo);
      const out = await call('api pr comments', [
        'api', ...host, '--paginate', `repos/${slug}/issues/${n}/comments`,
        '--jq', '[.[]|{id,author:.user.login,body,createdAt:.created_at,url:.html_url}]',
      ]);
      const pages = out.split('\n').filter((l) => l.trim() !== '').map((l) => list(parseJson('api pr comments', l)));
      return pages.flat().map((c) => ({
        id: Number(c['id']), author: String(c['author'] ?? ''), body: String(c['body'] ?? ''),
        createdAt: String(c['createdAt'] ?? ''), url: String(c['url'] ?? ''),
      }));
    },
    async prComment(repo, n, bodyFile) {
      const out = await call('pr comment', ['pr', 'comment', '--repo', repo, '--body-file', bodyFile, '--', String(n)]);
      return out.trim();
    },
    async reviewThreadRoot(repo, n, commentId) {
      const { host, slug } = apiRepo('api review thread', repo);
      // a reply's in_reply_to_id is its thread's first comment; reading the comment itself works however long the thread
      const r = await exec(bin, [
        'api', ...host, `repos/${slug}/pulls/comments/${commentId}`, '--jq', '[(.in_reply_to_id // .id), .pull_request_url]|@tsv',
      ], { env: GH_ENV });
      if (r.code !== 0) {
        if (/HTTP 404/.test(r.stderr)) return undefined;
        throw new GhError('api review thread', r.stderr.trim().slice(0, 500));
      }
      const [root = '', pr = ''] = r.stdout.trim().split('\t');
      return pr.toLowerCase().endsWith(`/repos/${slug}/pulls/${n}`.toLowerCase()) && root !== '' ? Number(root) : undefined;
    },
    async replyToReviewComment(repo, n, commentId, bodyFile) {
      const { host, slug } = apiRepo('api review reply', repo);
      const out = await call('api review reply', [
        'api', ...host, '-X', 'POST', `repos/${slug}/pulls/${n}/comments/${commentId}/replies`, '-F', `body=@${bodyFile}`, '--jq', '.html_url',
      ]);
      return out.trim();
    },
    async resolveReviewThread(repo, n, commentId) {
      const { host, slug } = apiRepo('api review thread', repo);
      const [owner, name] = slug.split('/') as [string, string];
      // --paginate runs the jq filter per page: one "<thread id>\t<isResolved>" line per match
      const found = await call('api review thread', [
        'api', ...host, 'graphql', '--paginate', '-f', `query=${THREADS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${n}`,
        '--jq', `.data.repository.pullRequest.reviewThreads.nodes[]|select(.comments.nodes[0].databaseId==${commentId})|[.id,.isResolved]|@tsv`,
      ]);
      const [id, resolved] = (found.split('\n').find((l) => l.trim() !== '') ?? '').trim().split('\t');
      if (!id) throw new Error(`gh api review thread: no review thread starts with comment ${commentId} on ${slug}#${n}`);
      if (resolved === 'true') return;
      await call('api review thread', ['api', ...host, 'graphql', '-f', `query=${RESOLVE_MUTATION}`, '-f', `id=${id}`]);
    },
    async advisoryFork(repo, ghsa) {
      checkGhsa(ghsa);
      const { host, slug } = apiRepo('api advisory fork', repo);
      const out = await call('api advisory fork', ['api', ...host, '-X', 'POST', `repos/${slug}/security-advisories/${ghsa}/forks`]);
      const j = parseJson('api advisory fork', out) as { full_name?: unknown; clone_url?: unknown } | null;
      if (!j?.full_name || !j.clone_url) throw new Error(`gh api advisory fork returned no full_name or clone_url for ${ghsa}`);
      return { fullName: String(j.full_name), cloneUrl: String(j.clone_url) };
    },
    // the watcher's lists are capped (100 issues, 100 PRs, 20 failed runs) and not paginated: they are
    // polled every interval and gh lists the newest first, so a new one is always seen; an older one past
    // the cap is seen only once enough newer ones are closed (or, for failed runs, superseded)
    async listIssues(repo, p) {
      noDash('issue list', 'label', p.label);
      const out = await call('issue list', [
        'issue', 'list', '--repo', repo, '--label', p.label, '--state', 'open', '--json', 'number,url', '--limit', String(ISSUE_LIST_LIMIT),
      ]);
      return list(parseJson('issue list', out)).map((i) => ({ number: Number(i['number']), url: String(i['url'] ?? '') }));
    },
    async listPrs(repo) {
      const out = await call('pr list', ['pr', 'list', '--repo', repo, '--state', 'open', '--json', 'number,url,author', '--limit', String(PR_LIST_LIMIT)]);
      return list(parseJson('pr list', out)).map((p) => ({
        number: Number(p['number']), url: String(p['url'] ?? ''), author: login(p['author']),
      }));
    },
    async issueBoards(repo, n) {
      const { host, slug } = apiRepo('api project items', repo);
      const [owner, name] = slug.split('/') as [string, string];
      const cards: BoardCard[] = [];
      const hidden: string[] = [];
      let after: string | undefined;
      /** gh's stderr from a page read without the items it failed on. */
      let unreadable: string | undefined;
      // false once an item is left out for an error, or the last page allowed still had a next one
      let complete = true;
      for (let page = 0; page < BOARD_PAGES; page++) {
        // On a GraphQL error gh exits 1 but still prints the reply, `data` included (checked by smoke, gh 2.58).
        // GitHub nulls a board the token can't read (SAML/SSO, no access) and adds an error whose path is below
        // that item; such a reply is read without every item an error is below (it may be only partly there).
        // Any other error (a missing `project` scope) fails, and so does a read that leaves no card.
        const r = await exec(bin, [
          'api', ...host, 'graphql', '-f', `query=${ISSUE_BOARDS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${n}`,
          ...(after === undefined ? [] : ['-f', `after=${after}`]),
        ], { env: GH_ENV });
        const partial = r.code === 0 ? undefined : itemErrorsOnly(r.stdout);
        if (r.code !== 0 && partial === undefined) throw new GhError('api project items', r.stderr.trim().slice(0, 500));
        if (partial !== undefined) {
          unreadable = r.stderr.trim().slice(0, 500);
          complete = false;
        }
        const j = partial === undefined ? parseJson('api project items', r.stdout) : partial.reply;
        const issue = isObj(j) && isObj(j['data']) && isObj(j['data']['repository']) ? j['data']['repository']['issue'] : undefined;
        if (!isObj(issue)) throw new Error(`gh api project items returned no issue ${repo}#${n}: check that the issue exists and that the gh token can read it`);
        const items = issue['projectItems'];
        if (!isObj(items)) throw new Error(`gh api project items returned no project items for ${repo}#${n}: run gh auth refresh -s project so the token can read project boards`);
        const nodes = Array.isArray(items['nodes']) ? items['nodes'] : [];
        for (const [i, it] of nodes.entries()) {
          if (!isObj(it) || partial?.failed.has(i)) continue;
          const project = it['project'];
          if (typeof it['id'] !== 'string' || !isObj(project) || typeof project['id'] !== 'string') continue;
          if (it['isArchived'] === true || project['closed'] === true) {
            hidden.push(project['id']);
            continue;
          }
          const fields: BoardField[] = list(isObj(project['fields']) ? project['fields']['nodes'] : undefined)
            .filter((f) => typeof f['id'] === 'string')
            .map((f) => ({
              id: String(f['id']), name: String(f['name'] ?? ''),
              options: list(f['options'])
                .filter((o) => typeof o['id'] === 'string' && typeof o['name'] === 'string')
                .map((o) => ({ id: String(o['id']), name: String(o['name']) })),
            }));
          const values: Record<string, string> = {};
          for (const v of list(isObj(it['fieldValues']) ? it['fieldValues']['nodes'] : undefined)) {
            const fieldId = isObj(v['field']) ? v['field']['id'] : undefined;
            if (typeof v['optionId'] === 'string' && typeof fieldId === 'string') values[fieldId] = v['optionId'];
          }
          cards.push({
            itemId: it['id'],
            project: { id: project['id'], title: String(project['title'] ?? ''), url: String(project['url'] ?? '') },
            fields, values,
          });
        }
        const info = items['pageInfo'];
        if (!isObj(info) || info['hasNextPage'] !== true || typeof info['endCursor'] !== 'string') break;
        if (page === BOARD_PAGES - 1) complete = false;
        after = info['endCursor'];
      }
      if (cards.length === 0 && unreadable !== undefined) throw new GhError('api project items', unreadable);
      return { cards, complete, hidden };
    },
    async setBoardColumn(repo, p) {
      const { host } = apiRepo('api project move', repo);
      await call('api project move', [
        'api', ...host, 'graphql', '-f', `query=${SET_COLUMN_MUTATION}`, '-f', `project=${p.projectId}`, '-f', `item=${p.itemId}`,
        '-f', `field=${p.fieldId}`, '-f', `option=${p.optionId}`,
      ]);
    },
    async failedRuns(repo, p) {
      noDash('run list', 'branch', p.branch);
      if (p.workflow !== undefined) noDash('run list', 'workflow', p.workflow);
      const out = await call('run list', [
        'run', 'list', '--repo', repo, '--branch', p.branch, '--status', 'failure', '--json', 'databaseId,attempt,url,workflowName,headSha', '--limit', '20',
        ...(p.workflow === undefined ? [] : ['--workflow', p.workflow]),
      ]);
      return list(parseJson('run list', out)).map((r) => ({
        databaseId: Number(r['databaseId']), attempt: Number(r['attempt'] ?? 1), url: String(r['url'] ?? ''), workflowName: String(r['workflowName'] ?? ''),
        ...(typeof r['headSha'] === 'string' ? { headSha: r['headSha'] } : {}),
      }));
    },
  };
}
