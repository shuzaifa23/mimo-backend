const { createPrintJob } = require("./models/printJobModel");
const { createOrder } = require("./models/orderModel");
const { createPayment } = require("./models/paymentModel");
require("dotenv").config({ path: "./api/.env" });

console.log("SECRET_KEY:", process.env.JWT_SECRET);
const express = require("express");
const cors = require("cors");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const multer = require("multer");
const { PDFDocument } = require("pdf-lib");
const { v4: uuidv4 } = require("uuid");
const axios = require("axios");
const fs = require("fs");
const path = require("path");
const os = require("os");
const libre = require("libreoffice-convert");
const { promisify } = require("util");
const { OAuth2Client } = require("google-auth-library");
const crypto = require("crypto");

const libreConvert = promisify(libre.convert);
const { db, bucket } = require("./firebase");

// ================= APP =================
const app = express();
app.use(express.json({ limit: "100mb" }));
app.use(cors());
app.use(express.json());
const upload = multer({ storage: multer.memoryStorage() });
const SECRET_KEY = process.env.JWT_SECRET;
const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// ================= CASHFREE =================
const CASHFREE_BASE_URL = "https://sandbox.cashfree.com/pg";
const cashfreeHeaders = {
  "Content-Type": "application/json",
  "x-client-id": process.env.CASHFREE_APP_ID,
  "x-client-secret": process.env.CASHFREE_SECRET_KEY,
  "x-api-version": "2025-01-01",
};

// ================= AUTH MIDDLEWARE =================
const authenticateToken = (req, res, next) => {
  console.log("AUTH HEADER:", req.headers.authorization);
  const authHeader = req.headers.authorization;
  const token = authHeader?.split(" ")[1];

  if (!token) {
    console.error("❌ No token. Authorization header:", authHeader);
    return res.status(401).send("Token missing");
  }

  jwt.verify(token, SECRET_KEY, (err, decoded) => {
    if (err) {
      console.error("❌ JWT verify error:", err.message);
      return res.status(403).send("Invalid token");
    }

    // DEBUG — shows what is inside your token so we can diagnose issues
    console.log("🔍 Decoded token payload:", JSON.stringify(decoded));

    // Supports { userId }, { id }, or { user: { id } } shaped tokens
    const userId = decoded.userId || decoded.id || decoded.user?.id;

    if (!userId) {
      console.error("❌ No userId found in token. Payload:", JSON.stringify(decoded));
      return res.status(403).send("Invalid token payload");
    }

    req.user = { ...decoded, userId };
    next();
  });
};

// ================= PAGE COUNT =================
const getPages = async (file) => {
  let tempInput;

  try {
    if (file.mimetype === "application/pdf") {
      const pdfDoc = await PDFDocument.load(file.buffer);
      return pdfDoc.getPageCount();
    }

    const ext = file.originalname.split(".").pop();
    tempInput = path.join(os.tmpdir(), `${Date.now()}.${ext}`);

    fs.writeFileSync(tempInput, file.buffer);

    const pdfBuf = await libreConvert(
      fs.readFileSync(tempInput),
      ".pdf",
      undefined
    );

    const pdfDoc = await PDFDocument.load(pdfBuf);
    return pdfDoc.getPageCount();

  } catch (err) {
    console.error("Page count error:", err);
    return 1;

  } finally {
    if (tempInput && fs.existsSync(tempInput)) {
      fs.unlinkSync(tempInput);
    }
  }
};

// ================= STORAGE =================
const uploadToStorage = async (file) => {
  const fileName = `files/${Date.now()}_${file.originalname}`;
  const fileUpload = bucket.file(fileName);
  await fileUpload.save(file.buffer);
  return `https://storage.googleapis.com/${bucket.name}/${fileName}`;
};

// ================= REGISTER =================
app.post("/register", async (req, res) => {
  try {
    const { username, password, email, mobileNumber } = req.body;
    const existing = await db.collection("users").where("email", "==", email).get();
    if (!existing.empty) {
      return res.status(400).send("User already exists");
    }
    const hashedPassword = await bcrypt.hash(password, 10);
    const userId = uuidv4();

await db.collection("users").doc(userId).set({
  userId,
  username,
  email,
  password: hashedPassword,
  mobileNumber,
  googleUser: false,
  createdAt: Date.now()
});
    res.send("Registered successfully");
  } catch (err) {
  console.error(err);   // 👈 ADD THIS
  res.status(500).send("Login failed");
}
});

// ================= LOGIN =================
app.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;
    const snapshot = await db.collection("users").where("email", "==", email).get();
    if (snapshot.empty) return res.status(400).send("User not found");
    const doc = snapshot.docs[0];
    const user = doc.data();
    if (user.googleUser) return res.status(400).send("Use Google login");
    const valid = await bcrypt.compare(password, user.password);
    if (!valid) return res.status(400).send("Wrong password");
    // Fall back to Firestore doc ID if custom id field is missing
    const userId = user.id || doc.id;
    if (!userId) return res.status(500).send("User ID missing in database");
    const token = jwt.sign({ userId }, SECRET_KEY);
    res.json({ jwtToken: token });
  } catch (err) {
    console.error(err);
    res.status(500).send("Login failed");
  }
});

// ================= GOOGLE LOGIN =================
app.post("/google-login", async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).send("Token missing");
    const ticket = await googleClient.verifyIdToken({
      idToken: token,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    const payload = ticket.getPayload();
    const email = payload.email;
    const name = payload.name;
    const snapshot = await db.collection("users").where("email", "==", email).get();
    let userId;
    if (snapshot.empty) {
      userId = uuidv4();
      await db.collection("users").add({
        id: userId,
        username: name,
        email,
        password: null,
        mobileNumber: "",
        googleUser: true,
      });
    } else {
      const doc = snapshot.docs[0];
      // Fall back to Firestore doc ID if custom id field is missing
      userId = doc.data().id || doc.id;
    }
    if (!userId) return res.status(500).send("User ID missing in database");
    const jwtToken = jwt.sign({ userId }, SECRET_KEY);
    res.json({ jwtToken, name, email });
  } catch (err) {
    console.error(err);
    res.status(401).send("Google login failed");
  }
});

// ================= ONBOARDING =================
app.post("/onboarding", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { username } = req.body;
    if (!username) return res.status(400).send("Name required");
    const snapshot = await db.collection("users").where("userId", "==", userId).get();
    if (snapshot.empty) return res.status(404).send("User not found");
    await snapshot.docs[0].ref.update({ username, onboardingCompleted: true });
    res.send("Onboarding complete");
  } catch (err) {
    console.error(err);
    res.status(500).send("Failed onboarding");
  }
});

// ================= USER =================
app.get("/mimo/user", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const snapshot = await db.collection("users").where("userId", "==", userId).get();
    if (snapshot.empty) return res.status(404).send("User not found");
    const user = snapshot.docs[0].data();
    res.json({ name: user.username, email: user.email });
  } catch (err) {
    console.error(err);
    res.status(500).send("Error fetching user");
  }
});

// ================= PROFILE =================
app.get("/profile", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const snapshot = await db.collection("users").where("userId", "==", userId).get();
    if (snapshot.empty) return res.status(404).send("User not found");
    const user = snapshot.docs[0].data();
    res.json({
      username: user.username,
      email: user.email,
      mobileNumber: user.mobileNumber,
    });
  } catch (err) {
    console.error(err);
    res.status(500).send("Failed to fetch profile");
  }
});

app.put("/profile", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { username, mobileNumber } = req.body;
    const snapshot = await db.collection("users").where("userId", "==", userId).get();
    if (snapshot.empty) return res.status(404).send("User not found");
    await snapshot.docs[0].ref.update({ username, mobileNumber });
    res.send("Profile updated");
  } catch (err) {
    console.error(err);
    res.status(500).send("Update failed");
  }
});

// ================= SETTINGS =================
app.post("/settings", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const settings = req.body;
    const snapshot = await db.collection("users").where("userId", "==", userId).get();
    if (snapshot.empty) return res.status(404).send("User not found");
    await snapshot.docs[0].ref.update({ settings });
    res.send("Settings saved");
  } catch (err) {
    console.error(err);
    res.status(500).send("Failed to save settings");
  }
});

app.get("/settings", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const snapshot = await db.collection("users").where("userId", "==", userId).get();
    if (snapshot.empty) return res.status(404).send("User not found");
    const user = snapshot.docs[0].data();
    res.json(user.settings || {});
  } catch (err) {
    console.error(err);
    res.status(500).send("Failed to fetch settings");
  }
});

// ================= COINS =================
app.get("/mimo/coins", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const snapshot = await db.collection("users").where("userId", "==", userId).get();
    if (snapshot.empty) return res.status(404).send("User not found");
    const user = snapshot.docs[0].data();
    const coins = user.mimoCoins || { balance: 0, totalEarned: 0, totalUsed: 0 };
    res.json({
      balance: coins.balance,
      totalEarned: coins.totalEarned,
      totalUsed: coins.totalUsed,
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Error fetching coins" });
  }
});

app.post("/payment-success", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const now = new Date();

    const snapshot = await db
      .collection("print_jobs")
      .where("userId", "==", userId)
      .where("paymentStatus", "==", "pending")
      .get();

    if (snapshot.empty) {
      return res.status(400).json({ error: "No pending jobs found" });
    }

    // ✅ GENERATE ONLY ONCE HERE
    const printCode = Math.floor(1000 + Math.random() * 9000).toString();
    const expiresAt = new Date(now.getTime() + 12 * 60 * 60 * 1000);

    const batch = db.batch();

    snapshot.forEach((doc) => {
      batch.update(doc.ref, {
        paymentStatus: "completed",
        printCode,                 // ✅ SAME CODE FOR ALL FILES
        codeCreatedAt: now,
        codeExpiresAt: expiresAt,
        isPrinted: false,
        printerStatus: "ready",
      });
    });

    await batch.commit();

    res.json({
      message: "Payment success",
      printCode,   // ✅ RETURN TO FRONTEND
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Payment update failed" });
  }
});

// ================= UPLOAD =================
app.post("/upload", authenticateToken, upload.array("files"), async (req, res) => {
  try {
    const userId = req.user.userId;
    if (!userId) return res.status(401).send("User ID missing from token");

    // Clear old pending jobs
    const oldJobs = await db
      .collection("print_jobs")
      .where("userId", "==", userId)
       .where("paymentStatus", "==", "pending")
      .get();
    for (let doc of oldJobs.docs) {
      await doc.ref.delete();
    }

    let totalPages = 0;
    for (let file of req.files) {
      const pages = await getPages(file);
      totalPages += pages;
      const fileUrl = await uploadToStorage(file);
     const jobId = uuidv4();

await db.collection("print_jobs").doc(jobId).set({
  jobId,
  userId,

  sourceFile: {
    fileName: file.originalname,
    fileUrl,
    pages
  },

  pricing: {
    pricePerPage: 2.3,
    totalPages: pages,
    totalAmount: pages * 2.3
  },

  printStatus: {
    status: "uploaded"
  },

  paymentStatus: {
    status: "pending"
  },

  createdAt: Date.now()
});
    }

    const amount = Number((totalPages * 2.3).toFixed(2));
    res.json({ totalPages, amount });
  } catch (err) {
    console.error(err);
    res.status(500).send("Upload failed");
  }
});

// ================= CREATE ORDER =================
app.get("/verify-payment/:orderId", async (req, res) => {
  try {
    const { orderId } = req.params;

    // 🔍 Get payment status from Cashfree
    const response = await axios.get(
      `${CASHFREE_BASE_URL}/orders/${orderId}`,
      { headers: cashfreeHeaders }
    );

    const orderStatus = response.data.order_status;

    // ❌ If payment not successful
    if (orderStatus !== "PAID") {
      return res.json({
        success: false,
        status: orderStatus
      });
    }

    // ✅ Update ORDER
    await db.collection("orders").doc(orderId).update({
      status: "SUCCESS",
      paidAt: Date.now()
    });

    // ✅ Get jobs linked to this order
    const jobsSnapshot = await db
      .collection("print_jobs")
      .where("orderId", "==", orderId)
      .get();

    // ✅ Update all jobs
    for (let doc of jobsSnapshot.docs) {
      await doc.ref.update({
        paymentStatus: "paid",
        status: "ready_to_print"
      });
    }

    // 🎉 SUCCESS RESPONSE
    res.json({
      success: true,
      message: "Payment verified and updated"
    });

  } catch (err) {
    console.error(err.response?.data || err.message);
    res.status(500).send("Payment verification failed");
  }
});

// ================= VERIFY PAYMENT =================
app.get("/verify-payment/:orderId", async (req, res) => {
  try {
    const { orderId } = req.params;
    const response = await axios.get(
      `${CASHFREE_BASE_URL}/orders/${orderId}`,
      { headers: cashfreeHeaders }
    );
    res.json({ order_status: response.data.order_status });
  } catch (err) {
    console.error(err);
    res.status(500).send("Verification failed");
  }
});

// ================= CASHFREE WEBHOOK =================
app.post("/cashfree-webhook", express.raw({ type: "application/json" }), async (req, res) => {
  try {
    const rawBody = req.body.toString("utf8");
    const receivedSignature = req.headers["x-webhook-signature"];
    const timestamp = req.headers["x-webhook-timestamp"];

    if (receivedSignature && timestamp) {
      const signedPayload = timestamp + rawBody;
      const expectedSignature = crypto
        .createHmac("sha256", process.env.CASHFREE_SECRET_KEY)
        .update(signedPayload)
        .digest("base64");
      if (receivedSignature !== expectedSignature) {
        console.warn("Webhook signature mismatch");
        return res.status(403).send("Invalid signature");
      }
    }

    const event = JSON.parse(rawBody);

    if (event.type === "PAYMENT_SUCCESS_WEBHOOK") {
      const orderId = event.data.order.order_id;
      const userId = event.data.customer_details.customer_id;

      const orders = await db.collection("orders").where("orderId", "==", orderId).get();
      const orderBatch = db.batch();
      orders.forEach((doc) => orderBatch.update(doc.ref, { paymentStatus: "completed" }));
      await orderBatch.commit();

      const jobs = await db
        .collection("print_jobs")
        .where("userId", "==", userId)
        .where("paymentStatus", "==", "pending")
        .get();
      const jobsBatch = db.batch();
      jobs.forEach((doc) => jobsBatch.update(doc.ref, { paymentStatus: "completed" }));
      await jobsBatch.commit();
    }

    res.sendStatus(200);
  } catch (err) {
    console.error(err);
    res.sendStatus(500);
  }
});

// ================= GENERATE PRINT CODE =================
app.get("/generate-print-code", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;

    const snapshot = await db
      .collection("print_jobs")
      .where("userId", "==", userId)
      .where("paymentStatus", "==", "completed")
      .limit(1)
      .get();

    if (snapshot.empty) {
      return res.status(400).json({ error: "No paid jobs found" });
    }

    const data = snapshot.docs[0].data();

    res.json({
      printCode: data.printCode,
      expiresAt: data.codeExpiresAt,
    });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch print code" });
  }
});
// ================= PRINT BY CODE =================
app.post("/get-documents-by-code", async (req, res) => {
  try {
    const { printCode } = req.body;
    const now = new Date();

    if (!printCode) {
      return res.status(400).json({ error: "Print code required" });
    }

    const snapshot = await db
      .collection("print_jobs")
      .where("printCode", "==", printCode)
     .where("paymentStatus", "==", "completed")
      .get();

    if (snapshot.empty) {
      return res.status(404).json({ error: "Invalid code" });
    }

    const validDocs = [];

    for (const doc of snapshot.docs) {
      const data = doc.data();

      // ❌ Expired
      if (data.codeExpiresAt && new Date(data.codeExpiresAt) < now) {
        await doc.ref.update({
          printCode: null,
          codeExpiresAt: null,
        });
        continue;
      }

      // ❌ Already printed
      if (data.isPrinted) continue;

      validDocs.push({
        id: doc.id,
        file: data.file,
        copies: data.copies,
        url: data.fileUrl,
      });

      // 🔄 Mark as printing
      await doc.ref.update({
        printerStatus: "printing",
      });
    }

    if (validDocs.length === 0) {
      return res.status(400).json({
        error: "Code expired or already used",
      });
    }

    res.json({ documents: validDocs });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to fetch documents" });
  }
});

// ================= PRINT HISTORY =================
app.get("/print-history", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const snapshot = await db
      .collection("print_jobs")
      .where("userId", "==", userId)
      .get();

    const history = snapshot.docs.map((doc) => {
  const data = doc.data();

  let printerStatus = "Pending";

  if (data.status === "pending") printerStatus = "Pending Payment";
  else if (data.status === "paid") printerStatus = "Ready to Print";
  else if (data.status === "printing") printerStatus = "Printing";
  else if (data.status === "completed") printerStatus = "Completed";
  else if (data.status === "expired") printerStatus = "Expired";

  return {
    id: doc.id,
    file: data.fileName,
    details: `${data.pages} pages`,
    cost: `₹${(data.pages * 2.3).toFixed(2)}`,
    status: data.status,
    printerStatus,                 // ✅ ADD THIS
    printCode: data.printCode || "-",
    date: data.createdAt
      ? new Date(data.createdAt).toLocaleString()
      : "N/A",
  };
});

    res.json(history);
  } catch (err) {
    console.error(err);
    res.status(500).send("Failed to fetch history");
  }
});

// ================= PRINT SUMMARY =================
app.get("/print-summary", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;
    const snapshot = await db
      .collection("print_jobs")
      .where("userId", "==", userId)
      .where("status", "==", "printing")
      .get();

    const totalPrints = snapshot.size;
    let totalPages = 0;
    let totalAmount = 0;

    snapshot.forEach((doc) => {
      const data = doc.data();
      totalPages += data.pages || 0;
      totalAmount += (data.pages || 0) * 2.3;
    });

    res.json({
      totalPrints,
      totalPages,
      totalAmount: Number(totalAmount.toFixed(2)),
    });
  } catch (err) {
    console.error(err);
    res.status(500).send("Failed to fetch summary");
  }
});

app.post("/mark-printed", async (req, res) => {
  try {
    const { printCode } = req.body;

    if (!printCode) {
      return res.status(400).json({ error: "Print code required" });
    }

    const snapshot = await db
      .collection("print_jobs")
      .where("printCode", "==", printCode)
      .get();

    if (snapshot.empty) {
      return res.status(404).json({ error: "No jobs found" });
    }

    const batch = db.batch();

    snapshot.docs.forEach((doc) => {
      batch.update(doc.ref, {
        isPrinted: true,
        printerStatus: "completed",
        status: "completed",
      });
    });

    await batch.commit();

    res.json({ message: "Print completed successfully" });

  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to update print status" });
  }
});

// ================= START =================
app.listen(process.env.PORT || 3000, () => {
  console.log("🚀 Server running");
});