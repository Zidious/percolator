// Manual smoke test against the REAL `gh`. Not part of `pnpm test`.
//   node tests/smoke/gh.smoke.ts --issue <owner/repo#n | issue URL>
//     READ-ONLY: calls only `issue()` (no comments, no PRs) and prints the parsed issue as JSON to verify the field shapes.
//   node tests/smoke/gh.smoke.ts --pr <owner/repo#n | PR URL>
//     READ-ONLY: calls only `prReviewComments()`, `reviewThreadRoot()` and `prComments()` (what github.pr_reply reads through gh api:
//     the REST review comments, the GraphQL review threads, and the conversation comments via the issues endpoint, which needs no
//     Issues feature) and prints each review comment with the first comment of its thread, then the conversation comments.
//     It never posts, replies or resolves; the writing calls (`replyToReviewComment`, `resolveReviewThread`, `prComment`) have no smoke.
//   node tests/smoke/gh.smoke.ts --advisory <GHSA-xxxx-xxxx-xxxx> --repo <owner/repo>
//     WRITES: calls `advisoryFork()`, which asks GitHub to create the advisory's temporary private fork
//     (or returns the one it already has), and prints its full_name and clone_url. Needs admin or
//     security-manager rights on the repo and a draft advisory; the fork goes away with the advisory.
import { parseArgs } from 'node:util';
import { cliGh } from '../../src/tracker/gh.ts';
import { parsePr, parseTicket } from '../../src/tracker/ticket.ts';

const { values } = parseArgs({ options: { issue: { type: 'string' }, pr: { type: 'string' }, advisory: { type: 'string' }, repo: { type: 'string' } } });
if (values.advisory !== undefined) {
  if (values.repo === undefined) {
    console.error('usage: node tests/smoke/gh.smoke.ts --advisory <GHSA-xxxx-xxxx-xxxx> --repo <owner/repo>');
    process.exit(2);
  }
  const fork = await cliGh().advisoryFork(values.repo, values.advisory);
  console.log(JSON.stringify({ repo: values.repo, advisory: values.advisory, fork }, null, 2));
  console.log('gh smoke ok');
  process.exit(0);
}
if (values.pr !== undefined) {
  const gh = cliGh();
  const pr = parsePr(values.pr);
  const review = await gh.prReviewComments(pr.repo, pr.number);
  const reviewComments = [];
  for (const c of review) {
    reviewComments.push({ id: c.id, thread: await gh.reviewThreadRoot(pr.repo, pr.number, c.id) ?? null, author: c.author, url: c.url, body: c.body.slice(0, 60) });
  }
  const conversation = (await gh.prComments(pr.repo, pr.number)).map((c) => ({ id: c.id, author: c.author, url: c.url, body: c.body.slice(0, 60) }));
  console.log(JSON.stringify({ pr, reviewComments, conversation }, null, 2));
  console.log('gh smoke ok');
  process.exit(0);
}
if (values.issue === undefined) {
  console.error('usage: node tests/smoke/gh.smoke.ts --issue <owner/repo#n> | --pr <owner/repo#n> | --advisory <GHSA> --repo <owner/repo>');
  process.exit(2);
}
const ref = parseTicket(values.issue);
const issue = await cliGh().issue(ref.repo, ref.number);
console.log(JSON.stringify({ ref, issue }, null, 2));
console.log('gh smoke ok');
