import { type TuiStatusSnapshot } from "./status.ts";
export declare function formatStatusMessage(status: TuiStatusSnapshot): string;
export declare const tuiPlugin: {
    id: string;
    setup(context: any): (() => void) | void;
};
export default tuiPlugin;
