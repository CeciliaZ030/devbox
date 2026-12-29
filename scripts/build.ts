// Build dist/devbox for the cloud runner and Daytona workspace image.
import { mkdirSync } from "node:fs";
import { buildSelf } from "../src/core/self";

mkdirSync("dist", { recursive: true });
await buildSelf("dist/devbox");
console.log("built dist/devbox");
