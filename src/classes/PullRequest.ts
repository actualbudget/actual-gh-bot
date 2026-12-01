import type { Context, ProbotOctokit } from 'probot';

import { labels } from '../labels.js';

const COPILOT_USER_ID = 198982749;
const CODERABBIT_LOGIN = 'coderabbitai[bot]';
const FAILED_CONCLUSIONS = ['failure', 'timed_out'];
const GREEN_CONCLUSIONS = ['success', 'neutral', 'skipped'];

type TContext = Context<
  'pull_request' | 'pull_request_review' | 'pull_request_review_comment'
>;
type ReviewStatus =
  | 'changesRequested'
  | 'needsMoreApprovals'
  | 'approved'
  | 'readyForReview';

type BarebonesContext = {
  octokit: ProbotOctokit;
  payload: {
    repository: {
      owner: {
        login: string;
      };
      name: string;
    };
    pull_request?: any;
  };
};

export default class PullRequest {
  owner: string;
  repo: string;
  branch: string;
  number: number;
  data: TContext['payload']['pull_request'];
  octokit: ProbotOctokit;

  constructor(context: TContext | BarebonesContext) {
    this.octokit = context.octokit;

    this.owner = context.payload.repository.owner.login;
    this.repo = context.payload.repository.name;

    this.data = context.payload.pull_request;
    this.number = this.data.number;
    this.branch = this.data.base.ref;
  }

  get isDependabot() {
    return this.data.user?.login === 'dependabot[bot]';
  }

  static async getFromNumber(context: BarebonesContext, number: number) {
    const { data } = await context.octokit.pulls.get({
      owner: context.payload.repository.owner.login,
      repo: context.payload.repository.name,
      pull_number: number,
    });

    return new PullRequest({
      ...context,
      payload: {
        ...context.payload,
        pull_request: data,
      },
    });
  }

  // check_suite payloads carry no PR for PRs opened from forks, and the
  // commit -> PR lookup is empty for them too, so match on the head SHA.
  // ponytail: lists every open PR per event; switch to search if that gets slow
  // Several open PRs can share a head commit, so this returns all of them.
  static async getAllFromHeadSha(context: BarebonesContext, sha: string) {
    const openPulls = await context.octokit.paginate(
      context.octokit.pulls.list,
      {
        owner: context.payload.repository.owner.login,
        repo: context.payload.repository.name,
        state: 'open',
        per_page: 100,
      },
    );
    return openPulls
      .filter(p => p.head.sha === sha)
      .map(
        data =>
          new PullRequest({
            ...context,
            payload: {
              ...context.payload,
              pull_request: data,
            },
          }),
      );
  }

  get additionalLabels() {
    // "needs more approvals" is left out so that, once on a PR, it is carried
    // over like any non-bot label and never removed automatically.
    const labelNames = Object.values(labels)
      .filter(l => l !== labels.needsMoreApprovals)
      .map(l => l.name);
    return this.data.labels
      .map(l => l.name)
      .filter(name => !labelNames.includes(name));
  }

  async setLabelsByKeys(keys: Array<keyof typeof labels>) {
    await this.octokit.issues.setLabels({
      owner: this.owner,
      repo: this.repo,
      issue_number: this.number,
      labels: [
        ...new Set([
          ...this.additionalLabels,
          ...keys.map(key => labels[key].name),
        ]),
      ],
    });
  }

  async addLabel<LKey extends keyof typeof labels>(name: LKey) {
    await this.setLabelsByKeys([name]);
  }

  async clearLabels() {
    await this.octokit.issues.setLabels({
      owner: this.owner,
      repo: this.repo,
      issue_number: this.number,
      labels: this.additionalLabels,
    });
  }

  // 'pending' covers checks that are still running and commits whose checks
  // have not started yet, so a PR is only 'passing' once everything finished.
  async getCIStatus(): Promise<'failing' | 'pending' | 'passing'> {
    const workflowRuns = await this.octokit.paginate(
      this.octokit.actions.listWorkflowRunsForRepo,
      {
        owner: this.owner,
        repo: this.repo,
        head_sha: this.data.head.sha,
        per_page: 100,
      },
    );

    const latestRuns = new Map<string, (typeof workflowRuns)[number]>();
    for (const run of workflowRuns) {
      const key = `${run.workflow_id}:${run.event}`;
      const latest = latestRuns.get(key);
      if (latest == null || run.run_number > latest.run_number) {
        latestRuns.set(key, run);
      }
    }
    const latestSuiteIds = new Set(
      [...latestRuns.values()].map(run => run.check_suite_id),
    );
    const supersededSuiteIds = new Set(
      workflowRuns
        .map(run => run.check_suite_id)
        .filter(id => !latestSuiteIds.has(id)),
    );

    const suites = await this.octokit.paginate(
      this.octokit.checks.listSuitesForRef,
      {
        owner: this.owner,
        repo: this.repo,
        ref: this.data.head.sha,
        per_page: 100,
      },
    );

    let pending = false;
    let sawRun = false;
    for (const suite of suites) {
      if (supersededSuiteIds.has(suite.id)) {
        continue;
      }
      // A queued workflow has no check runs yet. Other apps leave suites
      // queued forever without ever running, so only workflow suites count.
      if (latestSuiteIds.has(suite.id) && suite.status !== 'completed') {
        pending = true;
      }
      const runs = await this.octokit.paginate(
        this.octokit.checks.listForSuite,
        {
          owner: this.owner,
          repo: this.repo,
          check_suite_id: suite.id,
          per_page: 100,
        },
      );
      if (runs.some(r => FAILED_CONCLUSIONS.includes(r.conclusion ?? ''))) {
        return 'failing';
      }
      sawRun ||= runs.length > 0;
      // Anything else that is not green (still running, cancelled, awaiting
      // approval, stale) is not a failure, but must not count as passing.
      pending ||= runs.some(
        r => !GREEN_CONCLUSIONS.includes(r.conclusion ?? ''),
      );
    }

    return pending || !sawRun ? 'pending' : 'passing';
  }

  async getRequiredReviews() {
    try {
      const { data } = await this.octokit.repos.getBranchProtection({
        owner: this.owner,
        repo: this.repo,
        branch: this.branch,
      });

      return (
        data.required_pull_request_reviews?.required_approving_review_count ?? 0
      );
    } catch {
      return 0;
    }
  }

  async getReviewStatus(): Promise<ReviewStatus> {
    // Reviews come oldest first, so every page is needed to see the latest.
    const everyReview = await this.octokit.paginate(
      this.octokit.pulls.listReviews,
      {
        owner: this.owner,
        repo: this.repo,
        pull_number: this.number,
      },
    );
    const allReviews = everyReview.filter(r =>
      ['APPROVED', 'CHANGES_REQUESTED'].includes(r.state),
    );

    // CodeRabbit has no write access, so it never counts as a reviewer below.
    // Its latest verdict stands across pushes (it approves once its comments
    // are resolved), and only blocks while no maintainer has reviewed.
    // Dismissed verdicts are kept in the running so that dismissing the latest
    // one clears it rather than reviving an older one.
    const codeRabbitVerdict = everyReview
      .filter(
        r => r.user?.login === CODERABBIT_LOGIN && r.state !== 'COMMENTED',
      )
      .at(-1)?.state;
    const unreviewed: ReviewStatus =
      codeRabbitVerdict === 'CHANGES_REQUESTED'
        ? 'changesRequested'
        : 'readyForReview';

    const reviews = allReviews.filter(
      r =>
        r.commit_id === this.data.head.sha &&
        r.user?.login !== CODERABBIT_LOGIN,
    );

    if (reviews.length < 1) return unreviewed;

    const latestReviewsObj: {
      [key: number]: {
        state: string;
        time: number;
        username: string;
        userId: number;
      };
    } = {};

    for (const r of reviews) {
      if (!r?.user?.id || !r.submitted_at) continue;

      const user = r.user.id;
      const time = new Date(r.submitted_at).getTime();

      const review = {
        state: r.state,
        username: r.user.login,
        userId: user,
        time,
      };

      if (!latestReviewsObj[user]) {
        latestReviewsObj[user] = review;
        continue;
      }

      if (latestReviewsObj[user].time < time) {
        latestReviewsObj[user] = review;
      }
    }

    const reviewerPermissions = await Promise.all(
      Object.values(latestReviewsObj).map(({ username }) =>
        this.octokit.repos.getCollaboratorPermissionLevel({
          owner: this.owner,
          repo: this.repo,
          username,
        }),
      ),
    );

    const pushReviewers = reviewerPermissions
      .filter(({ data }) => ['write', 'admin'].includes(data.permission))
      .map(d => d.data?.user?.id);

    const latestReviews = Object.values(latestReviewsObj).filter(({ userId }) =>
      pushReviewers.includes(userId),
    );

    if (!latestReviews.length) return unreviewed;

    if (latestReviews.filter(r => r.state === 'CHANGES_REQUESTED').length > 0) {
      return 'changesRequested';
    }

    const copilotTaskInitiatorId =
      this.data.user?.id === COPILOT_USER_ID
        ? this.data.assignee?.id
        : undefined;
    const approvingReviews = latestReviews.filter(
      r => r.state === 'APPROVED' && r.userId !== copilotTaskInitiatorId,
    ).length;
    const requiredReviews = await this.getRequiredReviews();

    if (requiredReviews > approvingReviews) {
      return 'needsMoreApprovals';
    }

    if (approvingReviews > 0) {
      return 'approved';
    }

    // Only reached when the sole approval is the excluded Copilot task
    // initiator's, which leaves the PR effectively unreviewed.
    return unreviewed;
  }

  async isOrgMember(username: string): Promise<boolean> {
    try {
      await this.octokit.orgs.checkMembershipForUser({
        org: 'actualbudget',
        username,
      });
      return true;
    } catch {
      return false;
    }
  }

  async addAssignee(username: string) {
    await this.octokit.issues.addAssignees({
      owner: this.owner,
      repo: this.repo,
      issue_number: this.number,
      assignees: [username],
    });
  }
}
