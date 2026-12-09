"""Exercise the release entry point with real Git/NPM and no GitHub writes."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / ".github/scripts/release.sh"
REPO = "Stark-X/omp-intercom"
FAKE_GH = """#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
args = sys.argv[1:]
data = json.loads(Path(os.environ["FIXTURE"]).read_text())
if args[:1] == ["api"]:
    endpoint = args[-1]
    if "/commits/" in endpoint:
        print(json.dumps(data["associated"]))
    elif "/pulls/10/files?" in endpoint:
        for page in data["pages"]:
            print(json.dumps(page))
    elif endpoint.endswith("/pulls/10"):
        print(json.dumps(data["pr"]))
    else:
        sys.exit("Unexpected API: " + endpoint)
elif args == ["auth", "setup-git"]:
    pass
elif args[:2] == ["release", "view"]:
    result = Path(os.environ["RELEASE_RECORD"])
    if not result.exists():
        sys.exit(1)
    print(result.read_text())
elif args[:2] == ["release", "create"] and "--verify-tag" in args:
    if data.get("fail_create"):
        sys.exit("Simulated GitHub Release outage")
    url = "https://example.invalid/releases/" + args[2]
    Path(os.environ["RELEASE_RECORD"]).write_text(url)
    print(url)
else:
    sys.exit("Unexpected gh command: " + str(args))
"""


class ReleaseWorkflowTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.work = self.root / "work"
        self.work.mkdir()
        self.remote = self.root / "remote.git"
        self.git("init", "-q", "--bare", str(self.remote))
        self.git("init", "-q", "-b", "master")
        self.git("config", "user.email", "fixture@example.invalid")
        self.git("config", "user.name", "Fixture")
        self.git("remote", "add", "origin", str(self.remote))
        pkg = {"name": "omp-intercom", "version": "0.1.4"}
        (self.work / "package.json").write_text(json.dumps(pkg))
        (self.work / "package-lock.json").write_text(
            json.dumps({**pkg, "lockfileVersion": 3, "packages": {"": pkg}})
        )
        self.git("add", ".")
        self.git("commit", "-qm", "Fixture v0.1.4")
        self.git("commit", "--allow-empty", "-qm", "Merged fixture")
        self.merge = self.git("rev-parse", "HEAD")
        self.git("push", "-q", "origin", "master")
        self.fake_gh = self.root / "gh"
        self.fake_gh.write_text(FAKE_GH)
        self.fake_gh.chmod(0o755)
        self.release_record = self.root / "released"
        base = {"ref": "master", "repo": {"full_name": REPO}}
        self.data = {
            "associated": [{"number": 10, "base": base,
                            "merged_at": "2026-12-09T06:22:57Z", "merge_commit_sha": self.merge}],
            "pr": {"merged": True, "base": base, "merge_commit_sha": self.merge, "changed_files": 1},
            "pages": [[{"filename": "src/adapter/session.ts"}]],
        }

    def git(self, *args):
        return subprocess.run(
            ["git", *args], cwd=self.work, check=True, capture_output=True, text=True
        ).stdout.strip()

    def run_release(self, *, event="push", ref="refs/heads/master", tested=None, pr=""):
        tested = tested or self.git("rev-parse", "HEAD")
        fixture = self.root / "api.json"
        fixture.write_text(json.dumps(self.data))
        return subprocess.run(
            ["bash", str(SCRIPT)], cwd=self.work, capture_output=True, text=True,
            env={**os.environ, "PATH": str(self.root) + os.pathsep + os.environ["PATH"],
                 "FIXTURE": str(fixture), "RELEASE_RECORD": str(self.release_record),
                 "GITHUB_REPOSITORY": REPO, "GITHUB_EVENT_NAME": event, "GITHUB_REF": ref,
                 "TESTED_SHA": tested, "RELEASE_PR": pr, "GITHUB_STEP_SUMMARY": str(self.root / "summary")},
        )

    def tags(self):
        return self.git("ls-remote", "--tags", "origin")

    def assert_ok(self, result, message):
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn(message, result.stdout)

    def assert_refused(self, result, message):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(message, result.stderr)
        self.assertEqual(self.tags(), "")

    def advance_master(self):
        self.git("commit", "--allow-empty", "-qm", "Later master commit")
        self.git("push", "-q", "origin", "master")
        return self.git("rev-parse", "HEAD")

    def test_automatic_release_and_duplicate_retry(self):
        self.assert_ok(self.run_release(), "Published v0.1.5")
        tag = self.tags()
        self.assertIn("refs/tags/v0.1.5", tag)
        master = self.git("rev-parse", "HEAD")
        self.assertEqual(tag.split()[0], master)
        self.assertIn("Release-PR: 10", self.git("log", "-1", "--format=%B"))
        self.assertEqual(json.loads((self.work / "package.json").read_text())["version"], "0.1.5")
        self.assertEqual(json.loads((self.work / "package-lock.json").read_text())["version"], "0.1.5")
        self.git("checkout", "--detach", self.merge)
        self.assert_ok(self.run_release(), "Release already published")
        self.assertEqual(self.tags(), tag)

    def test_backfill_on_newer_tested_master(self):
        self.advance_master()
        self.assert_ok(self.run_release(event="workflow_dispatch", pr="10"), "Published v0.1.5")

    def test_stale_success_cannot_publish_newer_master(self):
        self.advance_master()
        self.git("checkout", "--detach", self.merge)
        self.assert_refused(self.run_release(), "Master advanced after testing.")

    def test_git_tag_is_reused_after_release_api_failure(self):
        self.data["fail_create"] = True
        result = self.run_release()
        self.assertIn("Simulated GitHub Release outage", result.stderr)
        self.assertNotEqual(result.returncode, 0)
        tag = self.tags()
        self.assertIn("refs/tags/v0.1.5", tag)
        self.assertFalse(self.release_record.exists())
        self.git("checkout", "--detach", self.merge)
        self.data["fail_create"] = False
        self.assert_ok(self.run_release(), "Published v0.1.5")
        self.assertEqual(self.tags(), tag)

    def test_docs_tests_workflow_only_pr(self):
        self.data["pr"]["changed_files"] = 3
        self.data["pages"] = [[{"filename": "src/README.md"}, {"filename": "tests/session.test.ts"}],
                              [{"filename": ".github/workflows/ci.yml"}]]
        self.assert_ok(self.run_release(), "does not change the plugin")
        self.assertEqual(self.tags(), "")

    def test_renamed_plugin_file_counts(self):
        self.data["pages"] = [[{"filename": "docs/old.txt", "previous_filename": "src/adapter.js"}]]
        self.assert_ok(self.run_release(), "Published v0.1.5")

    def test_association_without_exact_merge_is_skipped(self):
        self.data["associated"][0]["merge_commit_sha"] = "f" * 40
        self.assert_ok(self.run_release(), "is not a PR merge")
        self.assertEqual(self.tags(), "")

    def test_incomplete_file_list_fails_closed(self):
        self.data["pr"]["changed_files"] = 2
        self.assert_refused(self.run_release(), "incomplete list of PR files")

    def test_non_master_and_pr_events_cannot_publish(self):
        self.assert_refused(self.run_release(event="workflow_dispatch", ref="refs/heads/feature", pr="10"),
                            "Only master")
        self.assert_refused(self.run_release(event="pull_request"), "master push or a manual dispatch")

    def test_unmerged_pr_cannot_be_backfilled(self):
        self.data["pr"]["merged"] = False
        self.assert_refused(self.run_release(event="workflow_dispatch", pr="10"), "is not merged")

    def test_pr_outside_tested_revision_cannot_be_backfilled(self):
        self.data["pr"]["merge_commit_sha"] = self.advance_master()
        self.git("checkout", "--detach", self.merge)
        self.assert_refused(self.run_release(event="workflow_dispatch", pr="10"), "not in the tested revision")
