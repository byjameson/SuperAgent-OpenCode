import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
/**
 * Reads the version from the nearest package.json walking up from the given module.
 * Works from both src/**\/*.ts and dist/**\/*.js, and in the standalone plugin repos
 * (plugins/superagent is a package subfolder with no own package.json).
 */
export function readNearestPackageVersion(fromUrl = import.meta.url) {
    try {
        let dir = dirname(fileURLToPath(fromUrl));
        for (let i = 0; i < 12; i++) {
            const candidate = join(dir, "package.json");
            if (existsSync(candidate)) {
                try {
                    const parsed = JSON.parse(readFileSync(candidate, "utf8"));
                    if (typeof parsed.version === "string" && parsed.version)
                        return parsed.version;
                }
                catch {
                    // invalid package.json: keep walking up
                }
            }
            const parent = dirname(dir);
            if (parent === dir)
                break;
            dir = parent;
        }
    }
    catch {
        // fall through
    }
    return "0.0.0";
}
