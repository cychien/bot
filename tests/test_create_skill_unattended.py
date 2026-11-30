import pathlib
import subprocess
import sys
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "skills" / "skill-master" / "create-skill" / "scripts" / "unattended.py"


class Unattended(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def lint(self, body, name="demo", reference=None):
        folder = pathlib.Path(self.tmp.name) / name
        (folder / "references").mkdir(parents=True)
        (folder / "SKILL.md").write_text(f"---\nname: {name}\ndescription: Waits for the user's approval of nothing.\n---\n\n" + textwrap.dedent(body))
        if reference:
            (folder / "references" / "more.md").write_text(textwrap.dedent(reference))
        r = subprocess.run([sys.executable, str(SCRIPT), str(folder)], capture_output=True, text=True)
        return r.returncode, r.stdout

    def test_a_hand_off_to_the_user_needs_an_autonomous_branch_beside_it(self):
        code, out = self.lint("""
            1. Confirm the intent with the user before drafting.
            2. If the scope is unclear, ask the user which part they mean. In an autonomous run, route it through autorun's `ask`.
            3. When the product cannot do it, stop and tell the user.
            """, reference="""
            Walk the user through the setup.
            """)
        self.assertEqual(code, 1)
        self.assertIn('SKILL.md:7: "Confirm the intent with the user"', out)
        self.assertIn('SKILL.md:9: "stop and tell"', out)
        self.assertNotIn("SKILL.md:8", out)
        self.assertIn('more.md:2: "Walk the user through"', out)

    def test_a_negated_hand_off_passes_but_a_negated_condition_does_not_hide_one(self):
        code, out = self.lint("""
            Never ask the user to paste a secret. Never print, copy, or ask the user for credentials.

            If salvo is not installed, stop and tell the user.
            """)
        self.assertEqual(code, 1)
        self.assertEqual(out.count("hands control"), 1)
        self.assertIn('SKILL.md:9: "stop and tell"', out)

    def test_code_blocks_the_description_and_the_autorun_contract_are_left_alone(self):
        self.assertEqual(self.lint("""
            ```
            ask the user and stop
            ```

            Do the work.
            """)[0], 0)
        self.assertEqual(self.lint("| `dead-end` | stuck | goes to the user |\n", name="autorun")[0], 0)

    def test_it_proves_itself_on_a_real_past_mistake(self):
        code, out = self.lint("""
            5. Present the full Accepted, Backlog, and Rejected output and wait for the user's approval before editing anything.
            """)
        self.assertEqual(code, 1)
        self.assertIn('"wait for the user"', out)


if __name__ == "__main__":
    unittest.main()
