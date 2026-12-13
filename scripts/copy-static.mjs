// Copies the UI's static files next to the compiled server (tsc only emits .js from .ts).
import { cp } from "node:fs/promises";

await cp(new URL("../src/ui/static", import.meta.url), new URL("../dist/ui/static", import.meta.url), { recursive: true });
