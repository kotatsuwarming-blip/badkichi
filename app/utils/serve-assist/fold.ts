/**
 * ラリー確認の「操作の説明」を開いて見せるか (serve-start-assist NFR-204、SSA-15 #370、作者の報告 inbox #285)。
 * 人が開閉したならそれを保つ (候補をまたいでも)。まだなら、セットの最初の 3 候補だけ開く (3 は作者の提案 2026-12-27、覆せる)
 */
export const HELP_OPEN_FIRST_N = 3

export function helpOpen(userChoice: boolean | null, decidedInSet: number): boolean {
  return userChoice ?? decidedInSet < HELP_OPEN_FIRST_N
}
