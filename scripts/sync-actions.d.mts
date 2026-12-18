export declare const REPO_ROOT: string
export declare const ACTIONS_DIR: string
export declare const ACTION_FILES: string[]
export declare const CLI_VERSION_PLACEHOLDER: string
export declare function parseActionCliVersion(yamlText: string): string | null
export declare function renderActionYaml(templateText: string, cliVersion: string): string
export declare function nextMirrorTag(existingTags: string[], major?: number): string
export declare function verifyActionTemplates(rootDir?: string): string
