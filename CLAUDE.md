# Pipeline Doctor

Investigates failed GitHub Actions runs, diagnoses code bugs, proposes a minimal patch, validates it in the target repo's CI and opens a PR. Build plan: one numbered step at a time.

## Commands

```bash
npm ci
npm run lint
npm run typecheck
npm test
```

Run all three checks before opening a PR.

## Workflow

- One build step per PR. Each step has an issue in this repo and a card on the "Pipeline Doctor roadmap" board.
- Before opening a PR, walk the owner through the change (files, packages, config, design choices) and wait for an OK.
- Branch: `step-X.Y-short-name`. Title: `type(scope): Step X.Y short summary` (lowercase, imperative, max 72 chars).
- PR body: attribution comment, `_Requested by **Nirmal**_`, `## Step X.Y: <title>`, one or two sentences, then `Closes #N`. No session or thread links.
- Squash merge. Head branches are deleted automatically.
- Scan the diff, commit messages and PR text for secrets and personal data before every PR.

## Safety rules

- The agent only reads and proposes. It gets read-only tools scoped to one repo and one commit, and returns a Repair Contract.
- All writes (apply patch, push branch, open PR) happen in deterministic code in `src/github/writer.ts`. Never give the agent a write tool.
- The diff policy and patch apply are the safety boundary. Change them only with unit tests.
- The `pipeline-doctor/` branch prefix is reserved for the agent's repair branches. Never use it for human work.

## Benchmark

- The target repo is `ncbaral/pipeline-doctor-sample`. Its `case-*` branches are benchmark fixtures: never change, rebase, merge or delete them.
- The answer key (`eval/answers.json`) lives only in this repo. Never put hints about the cases in the sample repo: no comments, docs, commit messages or branch names that describe a bug.
- Exception: an agent-opened PR's body may hold its diagnosis, evidence and diff. Its title stays neutral (`Pipeline Doctor repair: run <id>, attempt <n>`). Never merge agent PRs into `case-*` branches.
- The answer key is never sent to the agent.

## Never commit

`.env`, `secrets/`, `*.pem`, API keys or tokens.
