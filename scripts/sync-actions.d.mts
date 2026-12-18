export declare const REPO_ROOT: string
export declare const ACTIONS_DIR: string
export declare const ACTION_FILES: string[]
export declare function parseActionCliVersion(yamlText: string): string | null
export declare function nextMirrorTag(existingTags: string[], major?: number): string
export declare function verifyActionVersions(rootDir?: string): string
