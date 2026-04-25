const { db } = require("../firebase");

const createPayment = async (data) => {
  const ref = db.collection("payments").doc();

  await ref.set({
    paymentId: ref.id,
    orderId: data.orderId,
    userId: data.userId,
    amount: data.amount,
    paymentStatus: "success",
    paymentGateway: "cashfree",
    createdAt: Date.now()
  });

  return ref.id;
};

module.exports = { createPayment };