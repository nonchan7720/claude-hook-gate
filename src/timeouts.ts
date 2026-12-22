// gate のコマンド 1 本の実行時間の上限（gate.yaml の max_timeout、秒）。gate.ts・session_start・共有ロックや実行中一覧の残骸判定が使う。

export const DEFAULT_MAX_TIMEOUT = 600 // 秒。max_timeout の既定値
export const MAX_TIMEOUT_LIMIT = 3600 // 秒。max_timeout に設定できる最大（hooks/hooks.json の timeout と同じ）

/** gate.yaml の max_timeout。省略時・数値でない値・0 以下は DEFAULT_MAX_TIMEOUT、MAX_TIMEOUT_LIMIT を超える値は MAX_TIMEOUT_LIMIT。 */
export function maxTimeoutOf(cfg: { max_timeout?: unknown } | null | undefined): number {
  const v = cfg?.max_timeout
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return DEFAULT_MAX_TIMEOUT
  return Math.min(v, MAX_TIMEOUT_LIMIT)
}
