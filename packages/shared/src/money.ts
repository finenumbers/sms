export function formatKopeks(kopeks: number): string {
  if (!Number.isFinite(kopeks)) {
    throw new RangeError(`Invalid kopeks amount: ${String(kopeks)}`);
  }

  const rounded = Math.round(kopeks);
  const isNegative = rounded < 0;
  const abs = Math.abs(rounded);

  const wholeRub = Math.floor(abs / 100);
  const remKopeks = abs % 100;

  const groupedRub = String(wholeRub).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  const paddedKopeks = String(remKopeks).padStart(2, '0');
  const sign = isNegative ? '-' : '';

  return `${sign}${groupedRub},${paddedKopeks} ₽`;
}

export function rubToKopeks(rub: number | string): number {
  let normalizedStr: string;

  if (typeof rub === 'number') {
    if (!Number.isFinite(rub)) {
      throw new RangeError(`Invalid ruble amount: ${String(rub)}`);
    }
    normalizedStr = rub.toFixed(6);
  } else if (typeof rub === 'string') {
    normalizedStr = rub.trim().replace(/[\s\u00A0]/g, '').replace(',', '.');
    if (normalizedStr.length === 0) {
      throw new RangeError('Ruble amount string is empty');
    }
  } else {
    throw new RangeError(`Unsupported ruble amount type: ${typeof rub}`);
  }

  const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(normalizedStr);
  if (!match) {
    throw new RangeError(`Invalid ruble amount format: "${String(rub)}"`);
  }

  const sign = match[1] === '-' ? -1 : 1;
  const wholePart = Number.parseInt(match[2], 10);
  const fracRaw = match[3] ?? '';

  // Extract first 2 fractional digits for kopeks, and round half away from zero using the 3rd digit.
  const kopeksDigits = fracRaw.padEnd(2, '0').slice(0, 2);
  const thirdDigit = fracRaw.length >= 3 ? Number.parseInt(fracRaw[2], 10) : 0;

  let totalAbsKopeks = wholePart * 100 + Number.parseInt(kopeksDigits, 10);
  if (thirdDigit >= 5) {
    totalAbsKopeks += 1;
  }

  if (!Number.isSafeInteger(totalAbsKopeks)) {
    throw new RangeError(`Kopeks amount exceeds safe integer range: "${String(rub)}"`);
  }

  return totalAbsKopeks === 0 ? 0 : sign * totalAbsKopeks;
}

export function calculateSmsCostKopeks(pdu: number, pricePerPduKopeks: number): number {
  if (!Number.isFinite(pdu) || !Number.isFinite(pricePerPduKopeks)) {
    throw new RangeError('PDU and pricePerPduKopeks must be finite numbers');
  }
  if (pdu < 0 || pricePerPduKopeks < 0) {
    throw new RangeError('PDU and pricePerPduKopeks must be non-negative');
  }

  const intPdu = Math.trunc(pdu);
  const intPrice = Math.trunc(pricePerPduKopeks);

  if (intPdu === 0 || intPrice === 0) {
    return 0;
  }

  const total = intPdu * intPrice;
  if (!Number.isSafeInteger(total)) {
    throw new RangeError('Calculated SMS cost exceeds safe integer range');
  }

  return total;
}
