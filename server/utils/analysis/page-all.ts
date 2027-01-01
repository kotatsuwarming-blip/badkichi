/**
 * page-all — PostgREST は 1 回の応答を 1,000 行で切る (Supabase の max-rows。supabase-js は黙って先頭 1,000 行だけ返す)。
 * `range` で次のページを読み続けて全件を返す。作り直しの起動判定 (startRefineStage) が候補の予測 (1 試合で 1,000 行を超える) を
 * 読み切れず、写し済みの候補を「時刻の未確認」と誤った (ADL-28 #451、作者の報告 2027-01-01)。
 */
export const PAGE_SIZE = 1000

export interface PageResult<T> { data: T[] | null, error: unknown }

/**
 * query(from, to) に `.range(from, to)` を付けた問い合わせを渡す。ページが pageSize に満たなければ終わり。
 * エラーはそこまでの行と一緒に返す (呼び出し側は error を見て止める)
 */
export async function pageAll<T>(query: (from: number, to: number) => PromiseLike<PageResult<T>>, pageSize: number = PAGE_SIZE): Promise<{ data: T[], error: unknown }> {
  const out: T[] = []
  for (let from = 0; ; from += pageSize) {
    const r = await query(from, from + pageSize - 1)
    if (r.error) return { data: out, error: r.error }
    const rows = r.data ?? []
    out.push(...rows)
    if (rows.length < pageSize) return { data: out, error: null }
  }
}
