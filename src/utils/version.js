// The version of Rabble this process is running, from package.json. Read once:
// a new version runs from the next restart, so that is when it changes.

import { readFileSync } from "node:fs";

export const RABBLE_VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
