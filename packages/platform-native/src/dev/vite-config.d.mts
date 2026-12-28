export function buildAliases(
  appDir: string,
  repoRoot: string | null,
): Array<{ find: RegExp; replacement: string }>;

export function isInitialScanSymlinkCreate(
  type: string,
  stats: { ctimeMs: number; isSymbolicLink(): boolean } | undefined,
  scanStartedAt: number,
): boolean;

export interface NativeHmrPluginOptions {
  simPaths?: string[];
  excludePaths?: string[];
  hostRestartPaths?: string[];
  processRestartPaths?: string[];
  appDir?: string;
  repoRoot?: string | null;
  onEvent?: (type: string, data: unknown) => void;
  watchPaths?: string[];
}

export interface NativeHmrPlugin {
  name: string;
  apply: "serve";
  configureServer(server: { watcher: { add(paths: string[]): void } }): void;
  hotUpdate: {
    handler(
      this: { environment?: { name?: string } },
      opts: { type: string; file: string; timestamp: number; modules: unknown[] },
    ): unknown;
  };
}

export function nativeHmrPlugin(options: NativeHmrPluginOptions): NativeHmrPlugin;
