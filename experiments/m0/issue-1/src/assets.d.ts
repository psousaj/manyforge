// Bun resolves `with { type: "file" }` imports to the embedded asset path (string).
declare module "*.node" {
  const path: string;
  export default path;
}
