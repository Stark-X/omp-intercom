#!/usr/bin/env bash
set -euo pipefail

die() { printf '%s\n' "$*" >&2; exit 1; }
summary() { printf '%s\n' "$*" | tee -a "$GITHUB_STEP_SUMMARY"; }

[[ "${GITHUB_REF:-}" == refs/heads/master ]] || die 'Only master can publish a release.'
[[ "${TESTED_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || die 'Invalid tested commit SHA.'
[[ "$(git rev-parse HEAD)" == "$TESTED_SHA" ]] || die 'Checkout does not match the tested commit.'

case "${GITHUB_EVENT_NAME:-}" in
  push)
    # An association alone can include commits from a PR without the actual merge.
    RELEASE_PR="$(gh api --paginate "repos/$GITHUB_REPOSITORY/commits/$TESTED_SHA/pulls?per_page=100" |
      jq -rs --arg sha "$TESTED_SHA" '
        add | map(select(.base.ref == "master" and .merge_commit_sha == $sha and .merged_at != null))
        | if length > 1 then error("Ambiguous merged PR; dispatch manually")
          elif length == 1 then .[0].number else empty end
      ')"
    if [[ -z "$RELEASE_PR" ]]; then
      summary 'Skipped release: the tested commit is not a PR merge into master.'
      exit 0
    fi
    ;;
  workflow_dispatch) ;;
  *) die 'Only a master push or a manual dispatch can publish.' ;;
esac

[[ "${RELEASE_PR:-}" =~ ^[1-9][0-9]*$ ]] || die 'Invalid release PR number.'
pr="$(gh api "repos/$GITHUB_REPOSITORY/pulls/$RELEASE_PR")"
merged_sha="$(jq -er --arg repo "$GITHUB_REPOSITORY" '
  select(.merged == true and .base.ref == "master" and .base.repo.full_name == $repo)
  | .merge_commit_sha | select(type == "string" and test("^[0-9a-f]{40}$"))
' <<< "$pr")" || die "PR #$RELEASE_PR is not merged into this repository's master."
if [[ "$GITHUB_EVENT_NAME" == push && "$merged_sha" != "$TESTED_SHA" ]]; then
  die 'The PR merge SHA does not match the tested commit.'
fi
git merge-base --is-ancestor "$merged_sha" "$TESTED_SHA" ||
  die "PR #$RELEASE_PR is not in the tested revision."

changed_files="$(jq -er '.changed_files | select(type == "number" and . >= 0 and floor == .)' <<< "$pr")"
release_required="$(gh api --paginate "repos/$GITHUB_REPOSITORY/pulls/$RELEASE_PR/files?per_page=100" |
  jq -rs --argjson expected "$changed_files" '
    def affects_plugin:
      . == "package.json" or . == "package-lock.json" or startswith("skills/") or
      (startswith("src/") and (test("\\.(md|mdx|rst)$|/(LICENSE|NOTICE)(\\.[^/]+)?$"; "i") | not));

    add
    | if length == $expected then . else error("GitHub returned an incomplete list of PR files") end
    | any(.[]; any(.filename, .previous_filename; type == "string" and affects_plugin))
  ')"

if [[ "$release_required" == false ]]; then
  summary "Skipped release for #$RELEASE_PR because it does not change the plugin."
  exit 0
fi

marker="Release-PR: $RELEASE_PR"
gh auth setup-git
git fetch origin master
master_commit="$(git rev-parse FETCH_HEAD)"
git merge-base --is-ancestor "$TESTED_SHA" "$master_commit" ||
  die 'The tested revision is no longer on master.'

release_commit="$(git log --first-parent -1 --format=%H \
  --grep="^$marker$" --grep="^Compatibility-PR: $RELEASE_PR$" "$master_commit")"
if [[ -n "$release_commit" ]]; then
  tag="v$(git show "$release_commit:package.json" | jq -er .version)"
  printf 'Reusing %s from %s.\n' "$tag" "$release_commit"
else
  [[ "$master_commit" == "$TESTED_SHA" ]] ||
    die "Master advanced after testing. Dispatch Tests on master with PR #$RELEASE_PR to retry."
  tag="$(npm version patch --no-git-tag-version --ignore-scripts)"
  git add -- package.json package-lock.json
  git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
    commit -m "Release $tag" -m "$marker"
  release_commit="$(git rev-parse HEAD)"
  git push --atomic origin "HEAD:refs/heads/master" "HEAD:refs/tags/$tag" ||
    die "Atomic push failed. Check branch/tag rules and dispatch Tests with PR #$RELEASE_PR if needed."
fi

[[ "$(git ls-remote origin "refs/tags/$tag" | cut -f1)" == "$release_commit" ]] ||
  die "Tag $tag does not point to version commit $release_commit."

if release_url="$(gh release view "$tag" --repo "$GITHUB_REPOSITORY" --json url --jq .url 2>/dev/null)"; then
  summary "Release already published: $release_url"
  exit 0
fi

release_url="$(gh release create "$tag" --repo "$GITHUB_REPOSITORY" --verify-tag --title "$tag" \
  --generate-notes --notes "Released after merging #$RELEASE_PR.")"
summary "Published $tag from master: $release_url"
