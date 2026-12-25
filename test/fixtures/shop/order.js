const formatAddress = (address) => {
  const lines = [address.street, address.city];
  return lines.join(", ");
};

export async function describeOrder(order) {
  await null;
  return `Order ${order.id} to ${formatAddress(order.address)}`;
}
