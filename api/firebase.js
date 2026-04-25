const admin = require("firebase-admin");

const serviceAccount = require("./serviceAccountKey.json");

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  storageBucket: "visionprinttt-1fb8a.firebasestorage.app", // ← put here
});

const db = admin.firestore();
const bucket = admin.storage().bucket();

module.exports = { db, bucket };