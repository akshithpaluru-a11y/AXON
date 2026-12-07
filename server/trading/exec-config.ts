// Execution assumptions shared by the paper engine and the backtester, so research is costed the same way the
// paper engine trades. ASSUMPTIONS: set both fees to your venue tier. 0.15% maker / 0.25% taker is roughly a
// mid-volume Coinbase Advanced tier; base retail tiers are considerably higher.
export const EXEC = {
  takerFee: Number(process.env.AXON_TAKER_FEE ?? 0.0025),
  makerFee: Number(process.env.AXON_MAKER_FEE ?? 0.0015),
  orderStyle: (process.env.AXON_ORDER_STYLE === 'market' ? 'market' : 'limit') as 'market' | 'limit',
};
