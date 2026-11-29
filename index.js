require("dotenv").config();

if (!process.env.JWT_SECRET || !process.env.MONGO_URI) {
    throw new Error("Set JWT_SECRET and MONGO_URI in .env");
}

const mongoose = require("mongoose");
const ImageCleanup = require("./models/ImageCleanup");
const app = require("./app");
const cloudinary = require("cloudinary").v2;

async function retryImageCleanup() {
    const pending = await ImageCleanup.find().limit(100);

    for (const item of pending) {
        try {
            const result = await cloudinary.uploader.destroy(item.publicId, {
                resource_type: "image",
            });

            if (result.result === "ok" || result.result === "not found") {
                await item.deleteOne();
            } else {
                await ImageCleanup.updateOne(
                    { _id: item._id },
                    {
                        $inc: { attempts: 1 },
                        $set: { lastError: `Cloudinary result: ${result.result}` },
                    }
                );
            }
        } catch (err) {
            await ImageCleanup.updateOne(
                { _id: item._id },
                {
                    $inc: { attempts: 1 },
                    $set: { lastError: err.message || "Cloudinary deletion failed" },
                }
            );
        }
    }
}

async function start() {
    await mongoose.connect(process.env.MONGO_URI);
    await retryImageCleanup();

    const port = process.env.PORT || 3000;
    app.listen(port, "0.0.0.0", () => {
        console.log(`Server listening on port ${port}`);
    });
}

start().catch((err) => {
    console.error("Startup error:", err.message);
    process.exit(1);
});
