import type { AssetMovementType } from './api'

// Net do lançamento sob a ótica da carteira:
//   BUY / SUBSCRIPTION      → + (entrou na carteira)
//   SELL / FULL_REDEMPTION  → − (saiu da carteira)
//   COME_COTAS              → como vem do backend (já é -tax)
//   BONUS                   → 0
//
// Backend grava net_amount como valor absoluto da operação em
// _compute_net_amount (src/numis_geek/api/routes/asset_movements.py:272);
// a direção vem aqui, no display, pra COMPRA e RESGATE/VENDA não aparecerem
// com o mesmo sinal.
export function signedMovementNet(type: AssetMovementType, netAmount: number): number {
  if (type === 'SELL' || type === 'FULL_REDEMPTION') return -netAmount
  return netAmount
}
