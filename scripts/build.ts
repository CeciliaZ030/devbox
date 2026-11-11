// Build the single-file devbox at dist/devbox, the same file `devbox new`
// uploads to a box.
import { mkdirSync } from "node:fs";
import { buildSelf } from "../src/core/self";

mkdirSync("dist", { recursive: true });
await buildSelf("dist/devbox");
console.log("built dist/devbox");
