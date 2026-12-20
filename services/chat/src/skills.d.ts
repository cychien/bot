declare module "*.md" {
  const text: string;
  export default text;
}

declare module "*/agents/openai.yaml" {
  const text: string;
  export default text;
}
