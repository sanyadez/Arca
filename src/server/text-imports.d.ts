// CSS files of the web UI are imported as text (src/server/ui.ts).
declare module "*.css" {
  const text: string;
  export default text;
}
declare module "*.sh" {
  const text: string;
  export default text;
}
declare module "*.woff2" {
  const path: string;
  export default path;
}
