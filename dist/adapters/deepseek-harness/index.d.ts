export declare const name = "superagent-dsh";
export declare const inject: string[];
export interface DshAdapterConfig {
    dataDir?: string;
    configPath?: string;
    /** Project directory the injected memory block is built for (default: process.cwd()). */
    projectDir?: string;
    /** Optional explicit project id override. */
    projectId?: string;
}
export declare function dshProjectId(projectDir: string): string;
/**
 * Cordis plugin entrypoint. `ctx` is the DSH/Cordis context (structurally
 * typed to avoid a hard harness dependency).
 */
export declare function apply(ctx: any, rawConfig?: DshAdapterConfig): void;
declare const _default: {
    name: string;
    inject: string[];
    apply: typeof apply;
};
export default _default;
