/**
 * CRM のフックのテスト用に、Supabase のクエリビルダ（from().select().eq()... を 1 本の鎖で呼ぶ形）を真似る道具。
 * 呼ばれた順番を記録し、最後に await されたとき handler の返した値で解決する。
 */
export interface RecordedCall {
  table: string
  ops: Array<{ op: string; args: unknown[] }>
}

export interface MockResult {
  data: unknown
  error: unknown
  /** count を頼んだ呼び出し（delete({ count: 'exact' }) など）で返す件数 */
  count?: number | null
}

export type MockHandler = (call: RecordedCall) => MockResult | Promise<MockResult>

/**
 * maybeSingle() で呼ばれたのに handler が行の配列を返したときは、eq で指定された列が一致する先頭の 1 行（無ければ null）に直す。
 * 一覧用の handler を、1 行だけ取る呼び出しにもそのまま使えるようにする
 */
function adaptSingle(call: RecordedCall, result: MockResult): MockResult {
  if (!call.ops.some((o) => o.op === 'maybeSingle') || !Array.isArray(result.data)) return result
  const eqs = call.ops.filter((o) => o.op === 'eq').map((o) => o.args as [string, unknown])
  const row = (result.data as Array<Record<string, unknown>>).find((r) => eqs.every(([col, val]) => r[col] === val))
  return { ...result, data: row ?? null }
}

export function makeSupabaseMock(handler: MockHandler) {
  const calls: RecordedCall[] = []
  const rpcCalls: Array<{ name: string; args: unknown }> = []
  let rpcHandler: (name: string, args: unknown) => MockResult | Promise<MockResult> = () => ({ data: null, error: null })

  function chainFor(call: RecordedCall) {
    const proxy: unknown = new Proxy(
      {},
      {
        get(_t, prop) {
          if (prop === 'then') {
            return (resolve: (v: MockResult) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve(handler(call)).then((r) => adaptSingle(call, r)).then(resolve, reject)
          }
          return (...args: unknown[]) => {
            call.ops.push({ op: String(prop), args })
            return proxy
          }
        },
      }
    )
    return proxy
  }

  return {
    calls,
    rpcCalls,
    setRpc(fn: typeof rpcHandler) {
      rpcHandler = fn
    },
    client: {
      from(table: string) {
        const call: RecordedCall = { table, ops: [] }
        calls.push(call)
        return chainFor(call)
      },
      rpc(name: string, args: unknown) {
        rpcCalls.push({ name, args })
        return Promise.resolve(rpcHandler(name, args))
      },
    },
  }
}

export function hasOp(call: RecordedCall, op: string): boolean {
  return call.ops.some((o) => o.op === op)
}

export function opArgs(call: RecordedCall, op: string): unknown[] | undefined {
  return call.ops.find((o) => o.op === op)?.args
}
