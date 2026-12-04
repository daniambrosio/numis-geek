/* Spec 74 — fixture compartilhada do /api/expenses/summary pros testes. */
import type { ExpenseCategoryRow, ExpenseMonth, ExpenseSummaryOut } from '../lib/api'

const z = { brl: 0, usd: 0 }
const m2 = (brl: number) => ({ brl, usd: brl / 5 })

export function cat(
  id: string | null, name: string | null, expense = 0, income = 0, extra: Partial<ExpenseCategoryRow> = {},
): ExpenseCategoryRow {
  return { category_id: id, name, color: '#ff0000', expense: m2(expense), income: m2(income), count: 1, ...extra }
}

export function month(ym: string, partial = false, inAvg = true, over: Partial<ExpenseMonth> = {}): ExpenseMonth {
  return {
    ym, is_partial: partial, in_average: !partial && inAvg,
    expense: z, income: z, net: z, uncategorized: z, uncategorized_count: 0, uncategorized_pct: 0,
    by_category: [], by_subcategory: [], ...over,
  }
}

/** 12 fechados (2025-12..2026-11) + 2026-12 parcial; movimento só desde 2026-10. */
export function summaryFixture(): ExpenseSummaryOut {
  const yms = ['2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05', '2026-06',
    '2026-07', '2026-08', '2026-09', '2026-10', '2026-11']
  const months = yms.map(ym => month(ym, false, ym >= '2026-10'))
  months[10] = month('2026-10', false, true, {
    expense: m2(1300), income: m2(10000), net: m2(8700), uncategorized: m2(300), uncategorized_count: 2,
    by_category: [cat('r1', 'Alimentação', 1000), cat(null, null, 300), cat('r2', 'Trabalho', 0, 10000)],
    by_subcategory: [
      cat('s1', 'Mercado', 1000, 0, { parent_id: 'r1', kind: 'EXPENSE' }),
      cat('s2', 'Salário', 0, 10000, { parent_id: 'r2', kind: 'INCOME' }),
    ],
  })
  months[11] = month('2026-11', false, true, {
    expense: m2(700), income: z, net: m2(-700),
    by_category: [cat('r1', 'Alimentação', 700)],
    by_subcategory: [cat('s1', 'Mercado', 700, 0, { parent_id: 'r1', kind: 'EXPENSE' })],
  })
  months.push(month('2026-12', true, false, { expense: m2(99) }))
  return {
    as_of: '2026-12-04', avg_months: 2,
    avg_monthly_expense_12m: m2(1000), avg_monthly_income_12m: m2(5000), avg_monthly_net_12m: m2(4000),
    months,
    top_categories_12m: [cat('r1', 'Alimentação', 1700)],
    top_parties_12m: [{ party_id: 'p1', name: 'Pão de Açúcar', count: 3, total: m2(1700), avg_monthly: m2(850) }],
  }
}
