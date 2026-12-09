# Maintenance

[简体中文](MAINTENANCE.zh-CN.md)

## Tests

```sh
npm test
python3 tests/cross-harness.py /path/to/pi-intercom/index.ts
```

The cross-harness test expects `omp`, `pi`, and `pi-intercom` on `PATH` and uses a local model fixture. It checks broker sharing, delivery across projects, idle wake, quiet messages, reply correlation, session switching, and reconnect.

The **Tests** GitHub Actions workflow runs unit tests on Node.js 20 and 24 and cross-harness integration tests with pinned versions on every push and pull request.

## Translation maintenance

The **Update Simplified Chinese translations** workflow runs when the English catalog, README, maintenance guide, or third-party notices change on the default branch. It also supports manual runs from the default branch. It reuses the repair model provider settings described below, sends only changed English strings for catalog translation, and opens one review PR for the updated Chinese files. For changed Markdown documents, it uses the current Chinese document as a reference.

The workflow validates catalog keys and placeholders and checks that the translated Markdown preserves code blocks, inline code, headings, and link destinations. Review the translated prose before merging. The PR uses the repository Actions token and the same pull request creation permission as compatibility repairs. If a translation PR is already open, the workflow leaves it available for review and catches up on subsequent source changes after that PR merges.

The workflow records the English source revisions in `.github/translation-sources.json`. The interface falls back to English for missing messages or incompatible placeholders while translations are pending. Tests enforce exact catalog parity when the English catalog matches its recorded revision.

## Compatibility maintenance

**Upstream compatibility** is scheduled daily at 05:23 UTC+8 (21:23 UTC on the previous day). You can also run it from **Actions → Upstream compatibility → Run workflow**. It resolves the exact npm `latest` versions of Pi, OMP, Bun, and pi-intercom and runs the pinned baseline, each upstream update individually (OMP with Bun), and all updates together.

With a passing baseline and a reproducible failure on a changed version combination, the workflow uses OpenCode with your configured model provider to propose a repair. It runs unit tests and the entire integration matrix against the patch before opening a PR into `master` and requesting a GitHub review. One automated repair PR stays open at a time.

### Configure the repair model provider

Set these in the repository's [Actions variables](https://github.com/Stark-X/omp-intercom/settings/variables/actions) and [Actions secrets](https://github.com/Stark-X/omp-intercom/settings/secrets/actions).

| Setting | Location | Value |
| --- | --- | --- |
| `REPAIR_BASE_URL` | Variable | API prefix reachable by the GitHub-hosted runner, such as `https://gateway.example.com/v1` or `https://openrouter.ai/api/v1`. |
| `REPAIR_MODEL` | Variable | Exact model ID from the provider. Choose one that supports tool calls. |
| `REPAIR_API_KEY` | Secret | API key issued for that endpoint. |
| `REPAIR_API` | Optional variable | `chat-completions` (default), `responses`, or `anthropic-messages`. |

The agent appends `/chat/completions`, `/responses`, or `/messages` to the API prefix, according to the selected protocol. Its file edits are limited to adapter source, skills, and project documentation. For automatic PR creation, enable **Allow GitHub Actions to create and approve pull requests** in [Actions settings](https://github.com/Stark-X/omp-intercom/settings/actions). Tests and compatibility reports use the local model fixture and run without a repair provider.

The optional Actions variable `INTERCOM_REVIEWER` selects the requested reviewer. It defaults to the repository owner.

## Releases

When a PR merges into `master`, a push triggers **Tests**. The release job runs only after the Node 20/24 unit tests and pinned Pi/OMP integration tests pass. It checks the PR associated with the tested merge commit. Changes to source or resources in `src/` (excluding documentation and license or notice files), `skills/`, `package.json`, or `package-lock.json` qualify for a patch release. The check includes old paths of renamed files. PR runs, direct pushes without an associated PR merge, and documentation-, test-, or CI-only PRs do not publish.

The release job bumps both package version files, pushes the version commit and tag atomically, and creates a GitHub Release. The branch and tag rules must allow the job to push using `GITHUB_TOKEN`. A new version is cut only if the tested commit is still the tip of `master`. If it advanced, the job stops rather than publishing untested changes.

To backfill, go to **Actions → Tests → Run workflow**, select `master`, and enter the already merged plugin PR number. The workflow retests that master revision and checks that it contains the PR. If the version commit and tag already exist, it reuses them instead of bumping the version again.
