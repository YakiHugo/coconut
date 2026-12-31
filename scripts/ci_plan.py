"""Select offline checks from the actual PR merge tree. Unknown changes run everything."""
import json
import os
import subprocess
import sys


FULL = {"ui", "reader", "react", "service", "python", "bridge",
        "browser", "extended", "captions", "desktop", "container"}


def suites_for(path):
    if path in {"README.md", "AGENTS.md"}:
        return set()
    if path.startswith(("cli/", "skills/coconut/")) or path == "tests/service-cli.test.mjs":
        return {"cli"}
    # These generated assets change with frontend edits, including CSS-only edits.
    if path in {"reader/react-app.css", "reader/react-app.js", "reader/index.html"}:
        return {"ui", "browser"}
    if path.startswith("frontend/") and path.endswith((".css", ".ts", ".tsx")):
        if path.endswith(".css"):
            return {"ui", "browser"}
        return {"ui", "react", "reader", "browser", "extended"}
    if path.startswith("reader/"):
        return {"ui", "react", "reader", "browser", "extended", "bridge", "service"}
    if path.startswith("server/") and path.endswith(".mjs"):
        # Many desktop-* tests exercise the shared Node service directly.
        checks = {"service", "bridge", "browser", "extended", "container"}
        if path.startswith(("server/caption", "server/development-caption", "server/bilibili",
                            "server/source-", "server/video-", "server/public-http", "server/server.")):
            checks.add("captions")
        if path.startswith(("server/transcri", "server/ingestion", "server/clean-reading")):
            checks.add("python")
        return checks
    if path in {"scripts/build_caption_helper.py", "scripts/publish_desktop_release.mjs"} or path.startswith("desktop/"):
        return {"desktop", "bridge", "captions", "service", "python", "container"}
    if path in {"Dockerfile", ".dockerignore", "compose.yaml", "tests/service-container.mjs"}:
        return {"container", "service"}
    if "/" not in path and path.endswith(".py"):
        return {"python", "bridge", "service", "container"}
    if path.startswith("tests/"):
        if path.startswith("tests/desktop-") and path.endswith(".test.mjs"):
            if path == "tests/desktop-native-source-integration.test.mjs":
                return {"captions"}
            return {"bridge"}
        if path.startswith(("tests/react-", "tests/service-", "tests/vite-")) and path.endswith("-browser.mjs"):
            return {"browser", "extended"}
        if path.startswith("tests/react-") and path.endswith(".test.mjs"):
            return {"react"}
        if path.startswith("tests/service-") and path.endswith(".test.mjs"):
            return {"service"}
        if path.startswith(("tests/reader-", "tests/transcript-")) and path.endswith((".test.mjs", ".test.cjs")):
            return {"reader"}
    return FULL


def plan(paths):
    checks = set()
    for path in paths:
        checks.update(suites_for(path))
    if not paths:
        checks = FULL.copy()
    if "service" in checks:
        checks.discard("cli")  # service-*.test.mjs already includes service-cli
    if checks & {"ui", "reader", "react", "service", "cli", "python"}:
        checks.add("regression")
    return sorted(checks)


def merge_paths():
    if os.environ.get("GITHUB_EVENT_NAME") != "pull_request":
        return []
    # A depth-2 checkout has both parents of GitHub's synthetic merge. Compare
    # against the base, including both sides of renames, with no API file limit.
    try:
        parents = subprocess.check_output(["git", "show", "-s", "--format=%P", "HEAD"]).decode().split()
        if parents != [os.environ.get("BASE_SHA"), os.environ.get("HEAD_SHA")]:
            return []
        changes = subprocess.check_output(
            ["git", "diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--"])
        return os.fsdecode(changes).split("\0")[:-1]
    except (OSError, subprocess.CalledProcessError):
        return []


if __name__ == "__main__":
    checks = plan(merge_paths())
    print("Selected checks:", ", ".join(checks) or "metadata only", file=sys.stderr)
    print("checks=" + json.dumps(checks))
