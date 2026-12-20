import type { SkillFile } from "../../src/skill";

const images = import.meta.glob<string>("./assets/{abilities,skills}/*.{svg,png,webp}", { eager: true, import: "default", query: "?url" });

function bundledImage(key: string) {
  const path = `./assets/${key}`;
  return images[`${path}.svg`] ?? images[`${path}.png`] ?? images[`${path}.webp`];
}

export function abilityImage(id: string) {
  return bundledImage(`abilities/${id}`);
}

export function skillImage(name: string, files?: SkillFile[]) {
  const icon = files?.find((file) => file.path === "icon.svg" || file.path === "assets/icon.svg");
  return icon ? `data:image/svg+xml,${encodeURIComponent(icon.text)}` : bundledImage(`skills/${name}`);
}
