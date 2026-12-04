/* Spec 74 — recortes puros do summary de despesas. */
import { describe, expect, it } from 'vitest'
import { avgDivisor, categoryExpenseMatrix, closedMonths, subcategoryMatrix, windowStart } from './expenses'
import { cat, month, summaryFixture } from '../test/expensesFixture'

describe('expenses helpers', () => {
  it('closedMonths descarta o corrente e pega os últimos N', () => {
    const s = summaryFixture()
    expect(closedMonths(s, 6).map(m => m.ym)).toEqual(['2026-06', '2026-07', '2026-08', '2026-09', '2026-10', '2026-11'])
    expect(closedMonths(s, 12)).toHaveLength(12)
  })

  it('média divide só pelos meses com movimento (nunca 0)', () => {
    const s = summaryFixture()
    expect(avgDivisor(closedMonths(s, 6))).toBe(2)
    expect(avgDivisor([month('2026-01', false, false)])).toBe(1)
  })

  it('matriz categoria × mês: soma por raiz, sem categoria nomeada, média e moeda', () => {
    const ms = closedMonths(summaryFixture(), 6)
    const rows = categoryExpenseMatrix(ms, 'BRL')
    expect(rows.map(r => r.name)).toEqual(['Alimentação', 'Sem categoria'])  // Trabalho só tem renda
    expect(rows[0].values.slice(-2)).toEqual([1000, 700])
    expect(rows[0].avg).toBe(850)
    expect(categoryExpenseMatrix(ms, 'USD')[0].total).toBe(340)
  })

  it('matriz agrupa o excedente do top-N em "Outros"', () => {
    const m = month('2026-11', false, true, {
      by_category: [cat('a', 'A', 30), cat('b', 'B', 20), cat('c', 'C', 10)],
    })
    const rows = categoryExpenseMatrix([m], 'BRL', 1)
    expect(rows.map(r => r.name)).toEqual(['A', 'Outros (2)'])
    expect(rows[1].total).toBe(30)
  })

  it('matriz de subcategorias agrupa pela raiz, lado renda separado, sem categoria por último', () => {
    const ms = closedMonths(summaryFixture(), 12)
    const roots = new Map([['r1', { name: 'Alimentação', color: '#f00' }], ['r2', { name: 'Trabalho', color: '#0f0' }]])
    const groups = subcategoryMatrix(ms, 'BRL', roots)
    expect(groups.map(g => g.name)).toEqual(['Trabalho', 'Alimentação', 'Sem categoria'])
    const trab = groups[0]
    expect(trab.income?.total).toBe(10000)
    expect(trab.expense).toBeNull()
    expect(trab.subs[0]).toMatchObject({ name: 'Salário', kind: 'INCOME', total: 10000, avg: 5000 })
    expect(groups[2].expense?.total).toBe(300)
  })

  it('windowStart é o 1º dia do 1º mês da janela', () => {
    expect(windowStart(summaryFixture())).toBe('2025-12-01')
  })
})
