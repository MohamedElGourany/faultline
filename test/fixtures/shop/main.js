import { Basket } from "./basket.js";
import { describeOrder } from "./order.js";

const steps = {
  basket: () => new Basket([{ product: { price: 3 } }, { offer: { percent: 10 } }]).total(),
  order: (order) => describeOrder(order),
  callback: () => ["tea", null].map((name) => name.toUpperCase()),
};

globalThis.runShop = function runShop(step, value) {
  return steps[step](value);
};
