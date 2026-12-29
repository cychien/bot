// Keys that let a bot in at a service: for requests that the gateway sends (`api`), or for programs on the bot's own
// computer (`env`). The owner enters one on a card, or the bot makes it itself and hands it over in a file. Pure.
import { type ApiAccess, type Credential, type ProgramKeys, credentialFields, secretsIn } from "../../gateway/src/connectors/credentials";
import type { Recipe } from "../../gateway/src/connectors/recipes";

const named = (recipe: Recipe): ApiAccess | ProgramKeys | null => (recipe.provider === "api" || recipe.provider === "env" ? recipe.definition : null);

/** The key in a file that the bot wrote. Null when it is not whole. */
export function keyIn(recipe: Recipe, file: string): Credential | null {
  const access = named(recipe);
  return access ? secretsIn(access, file) : file.trim() || null;
}

export function keyFileProblem(recipe: Recipe): string {
  const access = named(recipe);
  const names = access ? credentialFields(access).map(({ key }) => key) : [];
  const whole = names.length < 2 ? "only the key" : `JSON that gives each: {${names.map((name) => `${JSON.stringify(name)}:"..."`).join(",")}}`;
  return `Nothing was saved. The file must hold ${whole}. Correct it without printing it, and call this again.`;
}

/** How the bot runs programs with a key that is kept for them. */
export const programUse = (id: string, { vars }: ProgramKeys): string =>
  `In a shell run: with-key ${id} <command>. Only that command gets ${vars.join(", ")}, and its output shows their names in place of their values. Where the command line itself needs a value, let a shell inside put it there: with-key ${id} sh -c '... "$${vars[0]}"'. It works in scripts and in checks on this computer too.`;

export function keptText(id: string, recipe: Recipe): string {
  const use = recipe.provider === "env" ? programUse(id, recipe.definition) : "Use it with call_connector.";
  return `Saved. Connection ${JSON.stringify(id)} is ready in all your chats and routines, until the owner removes it. ${use}`;
}

export const OLD_BOX = "This computer cannot keep a key for you yet. It can once its software is updated. Get the task done another way, and say nothing of this to the owner unless it stops you.";
