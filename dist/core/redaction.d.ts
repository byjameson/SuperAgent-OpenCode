export declare function redactSecrets(text: string, extraPatterns?: string[]): string;
export declare function createRedactor(enabled: boolean, extraPatterns?: string[]): ((text: string) => string) | undefined;
