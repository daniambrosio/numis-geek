/* Spec 74 — helpers puros do dashboard de despesas e do relatório de
 * Categorias. A regra do que é despesa mora no backend
 * (services/expenses.py); aqui só recortamos a resposta em matrizes. */
import type { ExpenseMonth, ExpenseSummaryOut, MoneyPair } from './api'

export type Ccy = 'BRL' | 'USD'

export function pick(p: MoneyPair | undefined, ccy: Ccy): number {
  if (!p) return 0
  return ccy === 'USD' ? p.usd : p.brl
}

/** Últimos `n` meses FECHADOS (sem o corrente), em ordem cronológica. */
export function closedMonths(s: ExpenseSummaryOut, n: number): ExpenseMonth[] {
  return s.months.filter(m => !m.is_partial).slice(-n)
}

/** Divisor da média num recorte: meses do recorte que entram na média
 * (desde o 1º mês com movimento). Nunca 0. */
export function avgDivisor(months: ExpenseMonth[]): number {
  return Math.max(1, months.filter(m => m.in_average).length)
}

export interface MatrixRow {
  key: string
  name: string
  color: string | null
  values: number[]
  total: number
  avg: number
}

/** Linhas = top-N categorias-raiz por despesa no recorte + "Outros";
 * colunas = meses do recorte. Só o lado despesa. */
export function categoryExpenseMatrix(
  months: ExpenseMonth[], ccy: Ccy, topN = 8,
): MatrixRow[] {
  const div = avgDivisor(months)
  const byKey = new Map<string, MatrixRow>()
  months.forEach((m, i) => {
    for (const c of m.by_category) {
      const v = pick(c.expense, ccy)
      if (!v) continue
      const key = c.category_id ?? '__none__'
      let row = byKey.get(key)
      if (!row) {
        row = { key, name: c.name ?? 'Sem categoria', color: c.color, values: months.map(() => 0), total: 0, avg: 0 }
        byKey.set(key, row)
      }
      row.values[i] += v
      row.total += v
    }
  })
  const rows = [...byKey.values()].sort((a, b) => b.total - a.total)
  const top = rows.slice(0, topN)
  const rest = rows.slice(topN)
  if (rest.length) {
    top.push({
      key: '__others__', name: `Outros (${rest.length})`, color: '#9ca3af',
      values: months.map((_, i) => rest.reduce((s, r) => s + r.values[i], 0)),
      total: rest.reduce((s, r) => s + r.total, 0), avg: 0,
    })
  }
  for (const r of top) r.avg = r.total / div
  return top
}

export interface SubGroup {
  rootId: string | null
  name: string
  color: string | null
  /** subtotal por lado — grupo misto mostra os dois */
  expense: MatrixRow | null
  income: MatrixRow | null
  subs: (MatrixRow & { kind: 'EXPENSE' | 'INCOME' })[]
}

/** Matriz subcategoria × mês agrupada pela raiz (relatório de /categories).
 * `rootNames` resolve nome/cor das raízes (o summary só traz as subs). */
export function subcategoryMatrix(
  months: ExpenseMonth[], ccy: Ccy,
  rootNames: Map<string, { name: string; color: string | null }>,
): SubGroup[] {
  const div = avgDivisor(months)
  const empty = () => months.map(() => 0)
  const groups = new Map<string, SubGroup>()
  const subRows = new Map<string, MatrixRow & { kind: 'EXPENSE' | 'INCOME' }>()

  const group = (rootId: string | null): SubGroup => {
    const key = rootId ?? '__none__'
    let g = groups.get(key)
    if (!g) {
      const meta = rootId ? rootNames.get(rootId) : undefined
      g = { rootId, name: meta?.name ?? (rootId ? '—' : 'Sem categoria'), color: meta?.color ?? null,
            expense: null, income: null, subs: [] }
      groups.set(key, g)
    }
    return g
  }
  const side = (g: SubGroup, kind: 'expense' | 'income'): MatrixRow => {
    if (!g[kind]) g[kind] = { key: `${g.rootId}:${kind}`, name: kind === 'expense' ? 'Subtotal despesa' : 'Subtotal renda', color: null, values: empty(), total: 0, avg: 0 }
    return g[kind]!
  }

  months.forEach((m, i) => {
    for (const c of m.by_subcategory) {
      const kind = c.kind === 'INCOME' ? 'INCOME' : 'EXPENSE'
      const v = kind === 'INCOME' ? pick(c.income, ccy) : pick(c.expense, ccy)
      if (!v) continue
      const g = group(c.parent_id ?? null)
      const key = c.category_id ?? '__none__'
      let row = subRows.get(key)
      if (!row) {
        row = { key, name: c.name ?? '—', color: c.color, values: empty(), total: 0, avg: 0, kind }
        subRows.set(key, row)
        g.subs.push(row)
      }
      row.values[i] += v
      row.total += v
      const sr = side(g, kind === 'INCOME' ? 'income' : 'expense')
      sr.values[i] += v
      sr.total += v
    }
    // "Sem categoria" não tem sub: vira um grupo só com o lado despesa.
    const unc = pick(m.uncategorized, ccy)
    if (unc) {
      const sr = side(group(null), 'expense')
      sr.values[i] += unc
      sr.total += unc
    }
  })

  const out = [...groups.values()]
  for (const g of out) {
    for (const r of [g.expense, g.income, ...g.subs]) if (r) r.avg = r.total / div
    g.subs.sort((a, b) => (a.kind === b.kind ? b.total - a.total : a.kind === 'EXPENSE' ? -1 : 1))
  }
  const weight = (g: SubGroup) => (g.expense?.total ?? 0) + (g.income?.total ?? 0)
  return out.sort((a, b) => (a.rootId === null ? 1 : b.rootId === null ? -1 : weight(b) - weight(a)))
}

/** Primeiro dia do primeiro mês da janela (link pra Movimentações). */
export function windowStart(s: ExpenseSummaryOut): string {
  return `${s.months[0]?.ym ?? s.as_of.slice(0, 7)}-01`
}
