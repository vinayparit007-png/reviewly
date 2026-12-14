export function charge(customerId: string, amount: number): number {
  const cents = Math.round(amount * 100);
  return cents;
}
