export interface GuardViolation {
  file: string;
  line: number;
  rule: string;
  detail: string;
}

export const ALLOWED_INTERNAL_DEPS: Readonly<Record<string, readonly string[]>>;

export function scanBufferForViolations(
  relativePath: string,
  buffer: Buffer,
): GuardViolation[];

export function listCandidateWorkspaceFiles(rootDir: string): string[];

export function scanWorkspaceForOssViolations(rootDir: string): {
  scannedFileCount: number;
  violations: GuardViolation[];
};

export function scanArchitectureBoundaries(rootDir: string): GuardViolation[];
