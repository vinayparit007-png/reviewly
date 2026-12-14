import { charge } from "../billing";

export function renew(plan: { price: number }) {
  return charge(plan.price);
}
