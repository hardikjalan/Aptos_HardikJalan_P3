// Dev/test only (the compiled app runs dist/src/engine/worker.js directly):
// register tsx inside the worker thread, then load the TypeScript worker.
import { register } from "tsx/esm/api";

register();
await import("./worker.ts");
