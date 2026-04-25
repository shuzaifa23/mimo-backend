const { db } = require("../firebase");

const createPrintJob = async (data) => {
  const ref = db.collection("print_jobs").doc();

  await ref.set({
    jobId: ref.id,
    userId: data.userId,
    fileName: data.fileName,
    fileUrl: data.fileUrl,
    pages: data.pages,
    copies: data.copies,
    color: data.color,
    status: "uploaded",
    createdAt: Date.now()
  });

  return ref.id;
};

module.exports = { createPrintJob };