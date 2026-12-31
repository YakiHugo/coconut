"""Check selective CI against its observable decisions and deployment boundaries."""
from pathlib import Path
import unittest

import yaml

from scripts.ci_plan import plan


WORKFLOWS = Path(__file__).resolve().parents[1] / ".github/workflows"


class CIChecks(unittest.TestCase):
    def test_mixed_pr_keeps_each_boundary_and_generated_assets_do_not_expand_css_to_native(self):
        css = plan(["frontend/app/style.css", "reader/index.html", "reader/react-app.css"])
        self.assertTrue({"browser", "ui"} <= set(css))
        self.assertFalse({"extended", "desktop", "container", "python"} & set(css))
        self.assertIn("cli", plan(["cli/read.mjs"]))
        mixed = plan(["frontend/app/library.tsx", "cli/read.mjs", "transcribe.py"])
        self.assertTrue({"react", "extended", "browser", "python", "service", "bridge"} <= set(mixed))
        self.assertNotIn("cli", mixed)  # already in service
        self.assertIn("desktop", plan(["desktop/main.mjs"]))
        self.assertIn("captions", plan(["server/caption-service.mjs"]))

    def test_unresolved_or_shared_changes_run_every_gate_before_release(self):
        jobs = yaml.safe_load((WORKFLOWS / "test.yml").read_text())["jobs"]
        checks = set(jobs) - {"gate", "publish-developer-release"}
        self.assertEqual(set(jobs["gate"]["needs"]), checks)
        for paths in ([], ["new-root/file"], [".github/workflows/test.yml"], ["pnpm-lock.yaml"],
                      ["README.md", "shared/source-identity.mjs"]):
            self.assertTrue(checks - {"plan"} <= set(plan(paths)), paths)
        publish = jobs["publish-developer-release"]
        self.assertIn("gate", publish["needs"])
        self.assertEqual(publish["if"], "github.event_name == 'push' && github.ref == 'refs/heads/main'")
        self.assertFalse(any(job.get("continue-on-error") for job in jobs.values()))

    def test_ui_artifact_uploads_cannot_collect_a_profile_or_entire_temp_directory(self):
        for workflow, directory in (("browser-acceptance", "coconut-react-authored"),
                                    ("desktop", "coconut-native-diagnostics")):
            jobs = yaml.safe_load((WORKFLOWS / (workflow + ".yml")).read_text())["jobs"]
            for job in jobs.values():
                for step in job.get("steps", []):
                    if not step.get("uses", "").startswith("actions/upload-artifact@"):
                        continue
                    for path in step["with"]["path"].splitlines():
                        if workflow == "desktop" and path.startswith(("desktop/dist/", "desktop/helper-build/")):
                            continue
                        self.assertRegex(path, r"^\$\{\{ runner\.temp \}\}/" + directory + r"/[\w-]+\.(png|json)$")
