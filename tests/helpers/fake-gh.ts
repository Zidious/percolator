import { checkGhsa, GhError } from '../../src/tracker/gh.ts';
import type {
  AdvisoryFork, BoardCard, BoardRead, FailedRun, Gh, Issue, IssueComment, IssueHit, IssueRef, PrRef, PrReview, PrState, PrView,
} from '../../src/tracker/gh.ts';

export type FakeGhMethod =
  | 'issue' | 'comment' | 'editComment' | 'deleteComment' | 'user' | 'findPr' | 'createPr' | 'editPr'
  | 'createIssue' | 'myIssues' | 'findComment' | 'release' | 'createRelease' | 'prReviews' | 'postReview' | 'prReviewComments' | 'prComments' | 'prComment' | 'reviewThreadRoot' | 'replyToReviewComment' | 'resolveReviewThread' | 'advisoryFork'
  | 'listIssues' | 'listPrs' | 'failedRuns' | 'prView' | 'readyPr' | 'retargetPr' | 'closePr' | 'issueBoards' | 'setBoardColumn';
export type FakePr = {
  number: number; url: string; repo: string; base: string; head: string; title: string; body: string;
  /** Defaults to the fake's user when unset. */
  author?: string;
  /** Defaults to 'OPEN'; only open PRs are found by `findPr` and listed by `listPrs`. */
  state?: PrState;
  draft?: boolean;
  /** The head commit `prView` reports (default ''). */
  headSha?: string;
  /** Default 'MERGEABLE'. */
  mergeable?: PrView['mergeable'];
  /** The comment `closePr` left. */
  closeComment?: string;
};
export type FakeRun = FailedRun & { repo: string; branch: string; workflow?: string };
export type FakeRelease = { repo: string; tag: string; target: string; notes: string; url: string };
export type FakeReview = { repo: string; number: number; body: string; url: string };

/** A card on board `id` with one single-select field (default `Status`); option ids are `<id>:<column>`; `at` is the column it sits in. */
export function boardCard(o: { id: string; title: string; columns: string[]; at?: string; field?: string; url?: string }): BoardCard {
  const fieldId = `${o.id}:field`;
  return {
    itemId: `${o.id}:item`,
    project: { id: o.id, title: o.title, url: o.url ?? `https://github.com/users/o/projects/${o.id}` },
    fields: [{ id: fieldId, name: o.field ?? 'Status', options: o.columns.map((c) => ({ id: `${o.id}:${c}`, name: c })) }],
    values: o.at === undefined ? {} : { [fieldId]: `${o.id}:${o.at}` },
  };
}

/** `root` is the id of the first comment of the comment's thread (its own id for a thread's first comment). */
export type FakeReviewComment = IssueComment & { repo: string; number: number; root: number };

/** In-memory `Gh`: issues with comments, a PR list, recorded `calls`, and `fail(method, message)`. */
export class FakeGh implements Gh {
  calls: { method: FakeGhMethod; args: unknown[] }[] = [];
  issues = new Map<string, Issue>();
  prs: FakePr[] = [];
  releases: FakeRelease[] = [];
  reviews: FakeReview[] = [];
  reviewComments: FakeReviewComment[] = [];
  resolvedThreads: { repo: string; number: number; commentId: number }[] = [];
  forks: ({ repo: string; ghsa: string } & AdvisoryFork)[] = [];
  runs: FakeRun[] = [];
  /** An issue's board cards, by `repo#n`. */
  boards = new Map<string, BoardCard[]>();
  /** issueBoards says its read left items out (an item it could not read, or the page limit). */
  partialBoards = false;
  /** issueBoards' `hidden`: boards whose item is archived or closed. */
  hiddenBoards: string[] = [];
  private nextRun = 1;
  /** Login that authors comments made through `comment()` and answers `user()`. */
  userLogin: string;
  /** Contents of each body file at the time of the call, in order (set by `readFile`). */
  bodies: string[] = [];
  private failures = new Map<FakeGhMethod, string>();
  private tick = 0;
  private nextPr = 1;
  private nextComment = 1;
  private nextReview = 1;

  constructor(
    o: { user?: string; now?: () => Date; readFile?: (file: string) => string } = {},
  ) {
    this.userLogin = o.user ?? 'perc-bot';
    this.now = o.now ?? (() => new Date(Date.UTC(2026, 0, 1, 0, 0, this.tick++)));
    this.readFile = o.readFile ?? (() => '');
  }

  private now: () => Date;
  private readFile: (file: string) => string;

  private key(repo: string, n: number): string {
    return `${repo}#${n}`;
  }

  /** Seed an issue; missing fields get defaults. */
  addIssue(repo: string, n: number, i: Partial<Issue> = {}): Issue {
    const issue: Issue = {
      number: n,
      title: `Issue ${n}`,
      body: '',
      url: `https://${repo}/issues/${n}`,
      state: 'OPEN',
      author: 'someone',
      comments: [],
      labels: [],
      ...i,
    };
    this.issues.set(this.key(repo, n), issue);
    return issue;
  }

  /** Seed a comment by another author. */
  addComment(repo: string, n: number, author: string, body: string): IssueComment {
    return this.push(repo, n, author, body);
  }

  fail(method: FakeGhMethod, message: string): void {
    this.failures.set(method, message);
  }

  /** Undo `fail(method)`. */
  heal(method: FakeGhMethod): void {
    this.failures.delete(method);
  }

  private enter(method: FakeGhMethod, args: unknown[]): void {
    this.calls.push({ method, args });
    const f = this.failures.get(method);
    if (f !== undefined) throw new GhError(method, f);
  }

  private push(repo: string, n: number, author: string, body: string): IssueComment {
    const issue = this.issues.get(this.key(repo, n));
    if (!issue) throw new GhError('issue comment', `issue ${repo}#${n} not found`);
    const id = this.nextComment++;
    const c: IssueComment = {
      id,
      author,
      body,
      createdAt: this.now().toISOString(),
      url: `${issue.url}#issuecomment-${id}`,
    };
    issue.comments.push(c);
    return c;
  }

  async issue(repo: string, n: number): Promise<Issue> {
    this.enter('issue', [repo, n]);
    const i = this.issues.get(this.key(repo, n));
    if (!i) throw new GhError('issue view', `Could not resolve to an issue with the number of ${n}.`);
    return structuredClone(i);
  }

  async comment(repo: string, n: number, bodyFile: string): Promise<string> {
    this.enter('comment', [repo, n, bodyFile]);
    const body = this.readFile(bodyFile);
    this.bodies.push(body);
    return this.push(repo, n, this.userLogin, body).url;
  }

  async editComment(repo: string, id: number, bodyFile: string): Promise<string> {
    this.enter('editComment', [repo, id, bodyFile]);
    const c = [...this.issues.entries()]
      .filter(([k]) => k.startsWith(`${repo}#`))
      .flatMap(([, i]) => i.comments)
      .find((x) => x.id === id);
    if (!c) throw new GhError('editComment', `comment ${id} not found`);
    c.body = this.readFile(bodyFile);
    this.bodies.push(c.body);
    return this.now().toISOString();
  }

  async deleteComment(repo: string, id: number): Promise<boolean> {
    this.enter('deleteComment', [repo, id]);
    for (const [k, i] of this.issues) {
      if (!k.startsWith(`${repo}#`)) continue;
      const at = i.comments.findIndex((x) => x.id === id);
      if (at >= 0) {
        i.comments.splice(at, 1);
        return true;
      }
    }
    return false;
  }

  async user(): Promise<string> {
    this.enter('user', []);
    return this.userLogin;
  }

  async findPr(repo: string, head: string): Promise<{ number: number; url: string } | undefined> {
    this.enter('findPr', [repo, head]);
    const p = this.prs.find((x) => x.repo === repo && x.head === head && (x.state ?? 'OPEN') === 'OPEN');
    return p ? { number: p.number, url: p.url } : undefined;
  }

  async createPr(repo: string, o: { base: string; head: string; title: string; bodyFile: string; draft?: boolean }): Promise<string> {
    this.enter('createPr', [repo, o]);
    const number = this.nextPr++;
    const url = `https://${repo}/pull/${number}`;
    const body = this.readFile(o.bodyFile);
    this.bodies.push(body);
    this.prs.push({ number, url, repo, base: o.base, head: o.head, title: o.title, body, ...(o.draft ? { draft: true } : {}) });
    return url;
  }

  async editPr(repo: string, n: number, bodyFile: string): Promise<void> {
    this.enter('editPr', [repo, n, bodyFile]);
    const p = this.prs.find((x) => x.repo === repo && x.number === n);
    if (!p) throw new GhError('pr edit', `no pull request found for ${repo}#${n}`);
    p.body = this.readFile(bodyFile);
    this.bodies.push(p.body);
  }

  private pr(repo: string, n: number, sub: string): FakePr {
    const p = this.prs.find((x) => x.repo === repo && x.number === n);
    if (!p) throw new GhError(sub, 'no pull request found');
    return p;
  }

  async prView(repo: string, n: number): Promise<PrView> {
    this.enter('prView', [repo, n]);
    const p = this.pr(repo, n, 'pr view');
    return {
      number: p.number, url: p.url, state: p.state ?? 'OPEN', isDraft: p.draft === true, baseRefName: p.base, headRefName: p.head,
      headRefOid: p.headSha ?? '', mergeable: p.mergeable ?? 'MERGEABLE',
    };
  }

  async readyPr(repo: string, n: number): Promise<void> {
    this.enter('readyPr', [repo, n]);
    this.pr(repo, n, 'pr ready').draft = false;
  }

  async retargetPr(repo: string, n: number, base: string): Promise<void> {
    this.enter('retargetPr', [repo, n, base]);
    this.pr(repo, n, 'pr edit').base = base;
  }

  async closePr(repo: string, n: number, comment: string): Promise<void> {
    this.enter('closePr', [repo, n, comment]);
    const p = this.pr(repo, n, 'pr close');
    p.state = 'CLOSED';
    p.closeComment = comment;
  }

  private inRepo(repo: string): Issue[] {
    return [...this.issues.entries()].filter(([k]) => k.startsWith(`${repo}#`)).map(([, i]) => i);
  }

  async createIssue(repo: string, o: { title: string; bodyFile: string }): Promise<string> {
    this.enter('createIssue', [repo, o]);
    const taken = [...this.inRepo(repo).map((i) => i.number), ...this.prs.filter((p) => p.repo === repo).map((p) => p.number)];
    const body = this.readFile(o.bodyFile);
    this.bodies.push(body);
    return this.addIssue(repo, Math.max(0, ...taken) + 1, { title: o.title, body, author: this.userLogin }).url;
  }

  async myIssues(repo: string): Promise<IssueHit[]> {
    this.enter('myIssues', [repo]);
    return this.inRepo(repo)
      .filter((i) => i.author === this.userLogin)
      .sort((a, b) => b.number - a.number)
      .slice(0, 50)
      .map((i) => ({ number: i.number, url: i.url, body: i.body }));
  }

  async findComment(repo: string, n: number, marker: string): Promise<IssueComment | undefined> {
    this.enter('findComment', [repo, n, marker]);
    const i = this.issues.get(this.key(repo, n));
    if (!i) throw new GhError('issue view', `Could not resolve to an issue with the number of ${n}.`);
    const c = i.comments.find((x) => x.body.includes(marker));
    return c ? structuredClone(c) : undefined;
  }

  async release(repo: string, tag: string): Promise<{ url: string; body: string } | undefined> {
    this.enter('release', [repo, tag]);
    const r = this.releases.find((x) => x.repo === repo && x.tag === tag);
    return r ? { url: r.url, body: r.notes } : undefined;
  }

  async createRelease(repo: string, o: { tag: string; target: string; notesFile: string }): Promise<string> {
    this.enter('createRelease', [repo, o]);
    if (this.releases.some((r) => r.repo === repo && r.tag === o.tag)) {
      throw new GhError('release create', `a release with tag ${o.tag} already exists`);
    }
    const notes = this.readFile(o.notesFile);
    this.bodies.push(notes);
    const url = `https://${repo}/releases/tag/${o.tag}`;
    this.releases.push({ repo, tag: o.tag, target: o.target, notes, url });
    return url;
  }

  async prReviews(repo: string, n: number): Promise<PrReview[]> {
    this.enter('prReviews', [repo, n]);
    return this.reviews.filter((r) => r.repo === repo && r.number === n).map((r) => ({ body: r.body, url: r.url }));
  }

  async postReview(repo: string, n: number, bodyFile: string): Promise<string> {
    this.enter('postReview', [repo, n, bodyFile]);
    const body = this.readFile(bodyFile);
    this.bodies.push(body);
    const url = `https://${repo}/pull/${n}#pullrequestreview-${this.nextReview++}`;
    this.reviews.push({ repo, number: n, body, url });
    return url;
  }

  /** Seed an inline review comment on a PR; `id` defaults to the next free one. */
  addReviewComment(repo: string, n: number, c: Partial<IssueComment> & { root?: number } = {}): IssueComment {
    const id = c.id ?? Math.max(0, ...this.reviewComments.map((x) => x.id)) + 1;
    const rc: FakeReviewComment = {
      id, author: 'someone', body: '', createdAt: this.now().toISOString(), url: `https://${repo}/pull/${n}#discussion_r${id}`, ...c, repo, number: n, root: c.root ?? id,
    };
    this.reviewComments.push(rc);
    return { id: rc.id, author: rc.author, body: rc.body, createdAt: rc.createdAt, url: rc.url };
  }

  /** The first comment of a thread: GitHub refuses a reply to, and a resolve through, any other comment of it. */
  private requireThreadRoot(method: FakeGhMethod, repo: string, n: number, id: number): void {
    const c = this.reviewComments.find((x) => x.repo === repo && x.number === n && x.id === id);
    if (!c) throw new GhError(method, `review comment ${id} not found on pull request ${n}`);
    if (c.root !== c.id) throw new GhError(method, `review comment ${id} is a reply; use the first comment of its thread, ${c.root}`);
  }

  async prComments(repo: string, n: number): Promise<IssueComment[]> {
    this.enter('prComments', [repo, n]);
    const i = this.issues.get(this.key(repo, n));
    if (!i) throw new GhError('api pr comments', `no pull request ${repo}#${n}`);
    return structuredClone(i.comments);
  }

  async prComment(repo: string, n: number, bodyFile: string): Promise<string> {
    this.enter('prComment', [repo, n, bodyFile]);
    const body = this.readFile(bodyFile);
    this.bodies.push(body);
    return this.push(repo, n, this.userLogin, body).url;
  }

  async reviewThreadRoot(repo: string, n: number, commentId: number): Promise<number | undefined> {
    this.enter('reviewThreadRoot', [repo, n, commentId]);
    return this.reviewComments.find((c) => c.repo === repo && c.number === n && c.id === commentId)?.root;
  }

  async prReviewComments(repo: string, n: number): Promise<IssueComment[]> {
    this.enter('prReviewComments', [repo, n]);
    return this.reviewComments.filter((c) => c.repo === repo && c.number === n)
      .map((c) => ({ id: c.id, author: c.author, body: c.body, createdAt: c.createdAt, url: c.url }));
  }

  async replyToReviewComment(repo: string, n: number, commentId: number, bodyFile: string): Promise<string> {
    this.enter('replyToReviewComment', [repo, n, commentId, bodyFile]);
    this.requireThreadRoot('replyToReviewComment', repo, n, commentId);
    const body = this.readFile(bodyFile);
    this.bodies.push(body);
    return this.addReviewComment(repo, n, { author: this.userLogin, body, root: commentId }).url;
  }

  async resolveReviewThread(repo: string, n: number, commentId: number): Promise<void> {
    this.enter('resolveReviewThread', [repo, n, commentId]);
    this.requireThreadRoot('resolveReviewThread', repo, n, commentId);
    this.resolvedThreads.push({ repo, number: n, commentId });
  }

  async advisoryFork(repo: string, ghsa: string): Promise<AdvisoryFork> {
    this.enter('advisoryFork', [repo, ghsa]);
    checkGhsa(ghsa);
    const parts = repo.split('/');
    const host = parts.length === 3 ? parts[0]! : 'github.com';
    const fullName = `${parts.slice(-2).join('/')}-${ghsa.toLowerCase()}`;
    const fork = { fullName, cloneUrl: `https://${host}/${fullName}.git` };
    this.forks.push({ repo, ghsa, ...fork });
    return fork;
  }

  /** Seed an open PR by another author; missing fields get defaults. */
  addPr(repo: string, p: Partial<FakePr> = {}): FakePr {
    const number = p.number ?? this.nextPr++;
    const pr: FakePr = {
      number, url: `https://${repo}/pull/${number}`, repo, base: 'main', head: `branch-${number}`, title: `PR ${number}`, body: '', ...p,
    };
    this.prs.push(pr);
    return pr;
  }

  /** Seed a failed workflow run; `workflow` is the file name `--workflow` may also match. */
  addFailedRun(repo: string, r: { branch: string; workflowName: string; workflow?: string }): FailedRun {
    const databaseId = this.nextRun++;
    const run: FakeRun = { databaseId, attempt: 1, url: `https://${repo}/actions/runs/${databaseId}`, workflowName: r.workflowName, repo, branch: r.branch };
    if (r.workflow !== undefined) run.workflow = r.workflow;
    this.runs.push(run);
    return { databaseId, attempt: 1, url: run.url, workflowName: run.workflowName };
  }

  /** Re-run a seeded failed run, which fails again: same id, next attempt. */
  rerun(databaseId: number): void {
    const run = this.runs.find((r) => r.databaseId === databaseId);
    if (run === undefined) throw new Error(`FakeGh: no run ${databaseId}`);
    run.attempt++;
  }

  async listIssues(repo: string, o: { label: string }): Promise<IssueRef[]> {
    this.enter('listIssues', [repo, o]);
    return this.inRepo(repo)
      .filter((i) => i.state === 'OPEN' && i.labels.includes(o.label))
      .map((i) => ({ number: i.number, url: i.url }));
  }

  async listPrs(repo: string): Promise<PrRef[]> {
    this.enter('listPrs', [repo]);
    return this.prs.filter((p) => p.repo === repo && (p.state ?? 'OPEN') === 'OPEN').map((p) => ({ number: p.number, url: p.url, author: p.author ?? this.userLogin }));
  }

  async issueBoards(repo: string, n: number): Promise<BoardRead> {
    this.enter('issueBoards', [repo, n]);
    return { cards: structuredClone(this.boards.get(this.key(repo, n)) ?? []), complete: !this.partialBoards, hidden: [...this.hiddenBoards] };
  }

  async setBoardColumn(repo: string, o: { projectId: string; itemId: string; fieldId: string; optionId: string }): Promise<void> {
    this.enter('setBoardColumn', [repo, o]);
    const card = [...this.boards].filter(([k]) => k.startsWith(`${repo}#`)).flatMap(([, cards]) => cards).find((c) => c.project.id === o.projectId && c.itemId === o.itemId);
    if (!card) throw new GhError('api project move', `no item ${o.itemId} on project ${o.projectId}`);
    const field = card.fields.find((f) => f.id === o.fieldId);
    if (!field) throw new GhError('api project move', `no field ${o.fieldId} on project ${o.projectId}`);
    if (!field.options.some((x) => x.id === o.optionId)) throw new GhError('api project move', `no option ${o.optionId} in field ${o.fieldId}`);
    card.values[o.fieldId] = o.optionId;
  }

  async failedRuns(repo: string, o: { branch: string; workflow?: string }): Promise<FailedRun[]> {
    this.enter('failedRuns', [repo, o]);
    return this.runs
      .filter((r) => r.repo === repo && r.branch === o.branch)
      .filter((r) => o.workflow === undefined || r.workflow === o.workflow || r.workflowName === o.workflow)
      .map((r) => ({ databaseId: r.databaseId, attempt: r.attempt, url: r.url, workflowName: r.workflowName, ...(r.headSha !== undefined ? { headSha: r.headSha } : {}) }));
  }
}
