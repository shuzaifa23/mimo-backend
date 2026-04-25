const { db } = require("../firebase");

const createOrder = async (data) => {
  const ref = db.collection("orders").doc();

  await ref.set({
    orderId: ref.id,
    userId: data.userId,
    jobId: data.jobId,
    totalAmount: data.totalAmount,
    status: "pending",
    createdAt: Date.now()
  });

  return ref.id;
};

module.exports = { createOrder };