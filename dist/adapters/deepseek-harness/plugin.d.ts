import { name as ADAPTER_NAME } from "./index.ts";
export interface DshPluginOptions {
    dataDir?: string;
    configPath?: string;
    projectDir?: string;
    /** Path to the built adapter module (default: this module's built dist file). */
    engineEntry?: string;
}
export declare const DSH_PACKAGE_NAME = "superagent-dsh";
/** Writes a DSH plugin package (package.json + index.mjs) into `targetDir`. */
export declare function writeDshPluginPackage(targetDir: string, options?: DshPluginOptions): {
    targetDir: string;
    packageName: string;
    dataDir: string;
    cordisPatchYaml: string;
};
export { ADAPTER_NAME };
