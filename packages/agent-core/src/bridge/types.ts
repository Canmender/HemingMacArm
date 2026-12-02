/**
 * Node 侧文件桥的公共类型（G7 / SPEC §3.4.1：`bridge/` 下沉）。
 *
 * 为什么不复用 `packages/web/src/lib/fileEdit/bridge.ts` 的类型：
 * 那一个文件里同时有**浏览器 preload 适配器**（`window.__heming_files`）与类型，
 * 直接搬过来会把 `window` 依赖带进 core。这里只声明桥的**最小结构契约**，
 * 与 web 侧同名类型保持结构兼容（web 的类型字段是这里的超集，赋值方向天然成立）。
 */

/** 一条根目录（与 `fileEdit/paths.ts` 的 `FileRoot` 同形；这里只用于文档索引）。 */
export interface BridgeRoot {
  name: string;
  path: string;
  mode: "read" | "write";
}

export type FileReadResponse =
  | {
      ok: true;
      content: string;
      bytes: number;
      encoding?: "utf-8" | "gbk";
    }
  | {
      ok: false;
      code?:
        | "invalid-path"
        | "outside-roots"
        | "symlink"
        | "not-found"
        | "not-file"
        | "too-large"
        | "binary"
        | "io"
        | "no-roots";
      error: string;
    };

/** 一条写盘/删除指令。 */
export interface FileWriteOp {
  kind: "write" | "delete";
  /** 目标绝对路径（正斜杠或反斜杠都可以，桥会 `path.resolve`）。 */
  path: string;
  /** `kind=write` 时的整份新内容。 */
  content?: string;
}

/** 批量写入结果。 */
export interface FileWriteResponse {
  ok: boolean;
  results?: { path: string; ok: boolean; error?: string }[];
  written?: number;
  deleted?: number;
  error?: string;
}

/** 搜索类失败的公共形状（glob / grep 共用）。 */
export type FileSearchFailure = {
  ok: false;
  code?: "invalid-pattern" | "outside-roots" | "no-roots" | "io" | "untrusted-sender";
  error: string;
};

export type FileGlobResponse =
  | { ok: true; root: string; paths: string[]; truncated: boolean; skipped?: string[] }
  | FileSearchFailure;

export interface FileGrepMatch {
  path: string;
  line: number;
  text: string;
}

export type FileGrepResponse =
  | {
      ok: true;
      root: string;
      matches: FileGrepMatch[];
      truncated: boolean;
      skipped?: string[];
      skippedFiles?: {
        total: number;
        tooLarge: number;
        binary: number;
        undecodable: number;
        other: number;
        sample: string[];
      } | null;
    }
  | FileSearchFailure;

export type FileImageResponse =
  | { ok: true; mime: string; bytes: number; base64: string }
  | {
      ok: false;
      code?: "invalid-path" | "outside-roots" | "symlink" | "not-found" | "not-file" | "too-large" | "unsupported-image" | "no-roots" | "io";
      error: string;
    };

/**
 * Node 侧文件桥的最小契约。
 *
 * 只声明 `createNodeFsBridge` 真正实现的方法；宿主（CLI / 评测）如果需要更多能力，
 * 自己按 web 侧 `FileFsBridge` 扩展——本类型是子集，赋值方向永远安全。
 */
export interface NodeFileBridge {
  read(payload: { roots: BridgeRoot[]; path: string }): Promise<FileReadResponse>;
  write(payload: { roots: BridgeRoot[]; ops: FileWriteOp[]; createParents?: boolean }): Promise<FileWriteResponse>;
  pickRoot(): Promise<string | null>;
  image?(payload: { roots: BridgeRoot[]; path: string }): Promise<FileImageResponse>;
  glob?(payload: { roots: BridgeRoot[]; pattern: string; dir?: string }): Promise<FileGlobResponse>;
  grep?(payload: { roots: BridgeRoot[]; pattern: string; dir?: string; include?: string }): Promise<FileGrepResponse>;
}
