/**
 * Reads the version from the nearest package.json walking up from the given module.
 * Works from both src/**\/*.ts and dist/**\/*.js, and in the standalone plugin repos
 * (plugins/superagent is a package subfolder with no own package.json).
 */
export declare function readNearestPackageVersion(fromUrl?: string): string;
