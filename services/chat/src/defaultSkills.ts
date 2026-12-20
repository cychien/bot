import createSkill from "../skills/create-skill/SKILL.md";
import reflect from "../skills/reflect/SKILL.md";
import policy from "../skills/shared/agents/openai.yaml";
import authoring from "../skills/shared/authoring.md";

function authoringSkill(key: string, introduction: string) {
  return {
    key,
    files: [
      { path: "SKILL.md", text: `${introduction.trimEnd()}\n\n${authoring}` },
      { path: "agents/openai.yaml", text: policy },
    ],
  };
}

export const DEFAULT_SKILLS = [authoringSkill("create-skill", createSkill), authoringSkill("reflect", reflect)];
