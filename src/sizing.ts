import type { ContractInfo } from "./types.ts";

export type SizeResult =
  | {
      ok: true;
      formattedSize: string;
      sizeNum: number;
      notionalUsdt: number;
      marginUsdt: number;
    }
  | {
      ok: false;
      reason: string;
      minNotionalUsdt: number;
      minMarginAtLeverage: number;
    };

function scalePow(decimals: number): number {
  return Math.pow(10, Math.max(0, decimals));
}

export function formatPrice(price: number, contract: ContractInfo): string {
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error(`Invalid price ${price} for ${contract.symbol}`);
  }
  const decimals = Math.max(0, contract.pricePlace);
  const scale = scalePow(decimals);
  const stepInt = Math.max(1, Math.round(contract.priceEndStep || 1));
  const rawInt = Math.round(price * scale);
  const snappedInt = Math.max(stepInt, Math.round(rawInt / stepInt) * stepInt);
  return (snappedInt / scale).toFixed(decimals);
}

export function minNotionalRequired(price: number, contract: ContractInfo): number {
  const minByNum = contract.minTradeNum * price;
  const minByUsdt = contract.minTradeUSDT;
  return Math.max(minByNum, minByUsdt);
}

export function minMarginRequired(price: number, leverage: number, contract: ContractInfo): number {
  const minNotional = minNotionalRequired(price, contract);
  // Add a 2% safety buffer above exact exchange minimum to avoid mark/fill price drift rejections
  return (minNotional * 1.02) / Math.max(1, leverage);
}

export function computeOrderSize(params: {
  marginUsdt: number;
  leverage: number;
  price: number;
  contract: ContractInfo;
}): SizeResult {
  const { marginUsdt, leverage, price, contract } = params;
  if (!Number.isFinite(marginUsdt) || marginUsdt <= 0) {
    return {
      ok: false,
      reason: "Requested margin must be > 0",
      minNotionalUsdt: minNotionalRequired(price, contract),
      minMarginAtLeverage: minMarginRequired(price, leverage, contract),
    };
  }
  if (!Number.isFinite(price) || price <= 0) {
    return {
      ok: false,
      reason: `Invalid market price (${price})`,
      minNotionalUsdt: 0,
      minMarginAtLeverage: 0,
    };
  }

  const volDecimals = Math.max(0, contract.volumePlace);
  const scale = scalePow(volDecimals);
  const stepNum = contract.sizeMultiplier > 0 ? contract.sizeMultiplier : 1 / scale;
  const stepInt = Math.max(1, Math.round(stepNum * scale));
  const minTradeInt = Math.max(stepInt, Math.ceil(contract.minTradeNum * scale - 1e-9));

  const targetNotional = marginUsdt * leverage;
  const rawQty = targetNotional / price;
  const rawInt = Math.floor(rawQty * scale + 1e-9);
  let qtyInt = Math.floor(rawInt / stepInt) * stepInt;

  const minUsdtWithBuffer = contract.minTradeUSDT * 1.02;
  const isQtyValid = (candidateInt: number): boolean => {
    if (candidateInt < minTradeInt) return false;
    const candidateQty = candidateInt / scale;
    return candidateQty * price >= minUsdtWithBuffer;
  };

  if (!isQtyValid(qtyInt)) {
    const bumpedInt = qtyInt + stepInt;
    const bumpedQty = bumpedInt / scale;
    const bumpedMargin = (bumpedQty * price) / leverage;
    if (isQtyValid(bumpedInt) && bumpedMargin <= marginUsdt * 1.05) {
      qtyInt = bumpedInt;
    } else {
      const minNotional = minNotionalRequired(price, contract);
      const minMargin = minMarginRequired(price, leverage, contract);
      return {
        ok: false,
        reason: `Order size too small for ${contract.symbol}: margin ${marginUsdt.toFixed(2)}U @ ${leverage}x (~${targetNotional.toFixed(2)}U notional) is below min requirement (~${minNotional.toFixed(2)}U notional / >=${minMargin.toFixed(2)}U margin)`,
        minNotionalUsdt: minNotional,
        minMarginAtLeverage: minMargin,
      };
    }
  }

  const sizeNum = qtyInt / scale;
  const notionalUsdt = sizeNum * price;
  const requiredMargin = notionalUsdt / leverage;
  return {
    ok: true,
    formattedSize: sizeNum.toFixed(volDecimals),
    sizeNum,
    notionalUsdt,
    marginUsdt: requiredMargin,
  };
}
