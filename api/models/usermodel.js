const { db } = require("../firebase");

const createUser = async (data) => {
  const ref = db.collection("users").doc();

  await ref.set({
    userId: ref.id,
    name: data.name,
    email: data.email,
    password: data.password,
    role: "user",
    createdAt: Date.now()
  });

  return ref.id;
};

const getUserByEmail = async (email) => {
  const snapshot = await db.collection("users").where("email", "==", email).get();

  if (snapshot.empty) return null;

  return snapshot.docs[0].data();
};

module.exports = { createUser, getUserByEmail };