/// <reference types="vite/client" />

declare module "virtual:preview-react" {
  const runtime: string;
  export default runtime;
}

declare module "fast-formula-parser" {
  type Position = { sheet: string; row: number; col: number };
  export default class FormulaParser {
    constructor(config?: {
      functions?: Record<string, (...args: { value: unknown }[]) => unknown>;
      onCell?: (at: Position) => unknown;
      onRange?: (range: { sheet: string; from: { row: number; col: number }; to: { row: number; col: number } }) => unknown[][];
    });
    static FormulaError: new (name: string) => Error;
    supportedFunctions(): string[];
    parse(formula: string, position: Position): unknown;
  }
}
