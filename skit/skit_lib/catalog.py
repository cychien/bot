"""The skills a source offers: `skills/<bundle>/<name>/SKILL.md`, where a bundle is a category folder."""
import pathlib
from dataclasses import dataclass

ALWAYS = "shared"
ALL = "all"


@dataclass(frozen=True)
class Skill:
    name: str
    bundle: str
    path: pathlib.Path


class Catalog:
    def __init__(self, root):
        self.root = pathlib.Path(root)
        self.skills = {}
        for skill_md in sorted(self.root.glob("skills/*/*/SKILL.md")):
            folder = skill_md.parent
            self.skills[folder.name] = Skill(folder.name, folder.parent.name, folder)
        if not self.skills:
            raise SystemExit(f"skit: {self.root} has no skills/<bundle>/<name>/SKILL.md; is it a skills repo?")
        self.bundles = {}
        for skill in self.skills.values():
            self.bundles.setdefault(skill.bundle, []).append(skill.name)

    def check_targets(self, targets):
        unknown = [t for t in targets if t != ALL and t not in self.bundles and t not in self.skills]
        if unknown:
            raise SystemExit(f"skit: no bundle or skill named {', '.join(unknown)}. Bundles: {', '.join(sorted(self.bundles))}; "
                             "`skit list --available` lists every skill.")

    def resolve(self, selections):
        """Every skill the selections name, plus the always-installed bundle once anything is selected. A selection the
        source no longer has selects nothing, so a removed bundle or skill drops out on the next update."""
        names = set(self.bundles.get(ALWAYS, [])) if selections else set()
        for target in selections:
            if target == ALL:
                names |= set(self.skills)
            elif target in self.bundles:
                names |= set(self.bundles[target])
            elif target in self.skills:
                names.add(target)
        return names

    def missing(self, selections):
        return [t for t in selections if t != ALL and t not in self.bundles and t not in self.skills]
