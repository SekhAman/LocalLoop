require("dotenv").config();

const mongoose = require("mongoose");
const ImageCleanup = require("./models/ImageCleanup");
const app = require("./app");

const cloudinary = require("cloudinary").v2;
const logger = require("./utils/logger");

const requiredEnvVariables = [
    "JWT_SECRET",
    "MONGO_URI",

    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_API_SECRET",

    "EMAIL_USER",
    "EMAIL_PASS",

    "FRONTEND_URLS",
];

function validateEnvironment() {
    const missing = requiredEnvVariables.filter(
        key => !process.env[key]
    );

    if (missing.length) {
        throw new Error(
            `Missing environment variables: ${missing.join(", ")}`
        );
    }

    if (process.env.JWT_SECRET.length < 32) {
        throw new Error(
            "JWT_SECRET must contain at least 32 characters"
        );
    }

    const paymentsEnabled =
        process.env.PAYMENTS_ENABLED !== "false";

    if (paymentsEnabled) {
        const paymentEnvVariables = [
            "RAZORPAY_KEY_ID",
            "RAZORPAY_KEY_SECRET",
            "RAZORPAY_WEBHOOK_SECRET",
        ];

        const missingPaymentVariables =
            paymentEnvVariables.filter(key => !process.env[key]);

        if (missingPaymentVariables.length) {
            throw new Error(
                `Missing payment environment variables: ${missingPaymentVariables.join(", ")}`
            );
        }

        if (
            process.env.NODE_ENV === "production" &&
            process.env.RAZORPAY_KEY_ID.startsWith("rzp_test_")
        ) {
            throw new Error(
                "Production environment is using Razorpay test credentials"
            );
        }
    }
}

async function retryImageCleanup() {
    const pending = await ImageCleanup.find()
        .sort({ createdAt: 1 })
        .limit(100);

    for (const item of pending) {
        try {
            const result = await cloudinary.uploader.destroy(
                item.publicId,
                {
                    resource_type: "image",
                }
            );

            if (
                result.result === "ok" ||
                result.result === "not found"
            ) {
                await item.deleteOne();
            } else {
                await ImageCleanup.updateOne(
                    { _id: item._id },
                    {
                        $inc: { attempts: 1 },
                        $set: {
                            lastError: `Cloudinary result: ${result.result}`,
                        },
                    }
                );
            }
        } catch (error) {
            await ImageCleanup.updateOne(
                { _id: item._id },
                {
                    $inc: { attempts: 1 },
                    $set: {
                        lastError: error.message,
                    },
                }
            );

            logger.error("Image cleanup failed", {
                publicId: item.publicId,
                message: error.message,
            });
        }
    }
}

let server;
let shuttingDown = false;

async function start() {
    validateEnvironment();

    await mongoose.connect(process.env.MONGO_URI);

    logger.info("MongoDB connected");

    await retryImageCleanup();

    const port = Number(process.env.PORT) || 3000;

    server = app.listen(port, "0.0.0.0", () => {
        logger.info("Server started", {
            port,
            environment: process.env.NODE_ENV || "development",
        });
    });
}

async function shutdown(signal) {
    if (shuttingDown) return;

    shuttingDown = true;

    logger.info("Shutdown started", { signal });

    const forceExit = setTimeout(() => {
        logger.error("Forced shutdown after timeout");
        process.exit(1);
    }, 10000);

    forceExit.unref();

    try {
        if (server) {
            await new Promise((resolve, reject) => {
                server.close(error => {
                    if (error) reject(error);
                    else resolve();
                });
            });
        }

        await mongoose.disconnect();

        logger.info("Shutdown completed");

        clearTimeout(forceExit);
        process.exit(0);

    } catch (error) {
        logger.error("Shutdown failed", {
            message: error.message,
        });

        clearTimeout(forceExit);
        process.exit(1);
    }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

process.on("unhandledRejection", error => {
    logger.error("Unhandled promise rejection", {
        message: error?.message || String(error),
    });

    shutdown("unhandledRejection");
});

process.on("uncaughtException", error => {
    logger.error("Uncaught exception", {
        message: error.message,
        stack: error.stack,
    });

    shutdown("uncaughtException");
});

start().catch(error => {
    logger.error("Application startup failed", {
        message: error.message,
        stack: error.stack,
    });

    process.exit(1);
});