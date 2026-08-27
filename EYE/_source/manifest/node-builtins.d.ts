// Minimal ambient types for the node built-ins used by the build-time manifest
// composition layer (compose-manifest.ts). Vendored so the _source layer
// typechecks without a @types/node dependency; the modules are real at runtime
// (Bun/Node). Keep in sync with the imports actually used.

declare module "node:fs" {
  export function existsSync(path: string): boolean;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
}
