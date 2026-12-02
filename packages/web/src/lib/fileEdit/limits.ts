/**
 * G7 / SPEC §3.4.3：源码已下沉到 `@heming/agent-core`，本文件退化为**同路径重导出**。
 *
 * 为什么保留这层：web 侧 40+ 个模块与 20+ 个测试文件都按 `./paths.js` 这种相对路径
 * 引用它，直接删会把「下沉」变成一次全仓改名；重导出让调用点零改动，
 * 同时保证**只有一份实现**（真源在 core，web 不再自己维护一份）。
 *
 * 浏览器/Electron 适配器（`window` 桥、`localStorage`）不在这里，仍留在宿主侧。
 */

export {
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_PATCH_BYTES,
  MAX_FILES_PER_PATCH,
  MAX_HUNK_LINES,
  SNIFF_BYTES,
  READ_MAX_LINES,
  READ_MAX_CHARS,
  GLOB_MAX_RESULTS,
  GREP_MAX_MATCHES,
  GREP_MAX_LINE_CHARS,
  EDIT_MAX_OLD_CHARS,
  EDIT_MAX_NEW_CHARS,
} from "@heming/agent-core";

