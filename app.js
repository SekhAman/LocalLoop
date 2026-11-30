require("dotenv").config();

// Imports used by your routes and middleware
const express = require("express");

const mongoose = require("mongoose");

const crypto = require("crypto");

const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const { rateLimit } = require("express-rate-limit");
const helmet = require("helmet");

const swaggerUi = require("swagger-ui-express");
const YAML = require("yaml");
const fs = require("fs");
const path = require("path");

const User = require("./models/user");
const Service = require("./models/service");
const ImageCleanup = require("./models/ImageCleanup");
const auth = require("./middleware/auth");
const errorHandler = require("./middleware/errorHandler");
const { serviceSchema } = require("./validation/serviceSchemas");
const { publicContactEmailSchema } = require("./validation/accountSchemas");
const sendEmail = require("./utils/sendEmail");
const Order = require("./models/order");
const Payment = require("./models/payment");
const paymentsEnabled = process.env.PAYMENTS_ENABLED !== "false";

const razorpay = paymentsEnabled
    ? require("./utils/razorpay")
    : null;
const WebhookEvent = require("./models/webhookEvent");
const requestLogger = require("./middleware/requestLogger");
const logger = require("./utils/logger");

const cors = require("cors");

const multer = require("multer");
const cloudinary = require("cloudinary").v2;


const app = express();

// Move your current middleware setup here:
app.set("trust proxy", 1);

app.use(helmet());

const allowedOrigins = (
    process.env.FRONTEND_URLS ||
    process.env.FRONTEND_URL ||
    "http://127.0.0.1:5000,http://localhost:5000"
)
    .split(",")
    .map(origin => origin.trim())
    .filter(Boolean);

app.use(cors({
    origin(origin, callback) {
        // Allow server-to-server requests and local scripts without Origin.
        if (!origin || allowedOrigins.includes(origin)) {
            return callback(null, true);
        }

        return callback(new Error("Origin not allowed by CORS"));
    },
    methods: ["GET", "POST", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization"],
    exposedHeaders: ["X-Request-ID"],
}));

app.use(requestLogger);


// Temporarily disable all payment and webhook endpoints.
app.use(
    ["/payments", "/webhooks/razorpay"],
    (req, res, next) => {
        if (!paymentsEnabled) {
            return res.status(503).json({
                message: "Payments are temporarily unavailable",
            });
        }

        next();
    }
);


app.post(
    "/webhooks/razorpay",
    express.raw({ type: "application/json" }),
    async (req, res) => {

        const signature = req.get("X-Razorpay-Signature");
        const eventId = req.get("x-razorpay-event-id");

        // Check required headers and raw body
        if (
            !Buffer.isBuffer(req.body) ||
            !signature ||
            !/^[a-f0-9]{64}$/i.test(signature) ||
            !eventId
        ) {
            return res.status(400).json({
                message: "Invalid webhook request",
            });
        }

        // Verify webhook signature using the separate webhook secret
        if (!process.env.RAZORPAY_WEBHOOK_SECRET) {
            console.error("Razorpay webhook secret is missing");

            return res.status(500).json({
                message: "Webhook configuration error",
            });
        }

        const expectedSignature = crypto
            .createHmac(
                "sha256",
                process.env.RAZORPAY_WEBHOOK_SECRET
            )
            .update(req.body)
            .digest("hex");

        const expectedBuffer = Buffer.from(expectedSignature, "hex");
        const receivedBuffer = Buffer.from(signature, "hex");

        if (
            expectedBuffer.length !== receivedBuffer.length ||
            !crypto.timingSafeEqual(
                expectedBuffer,
                receivedBuffer
            )
        ) {
            return res.status(400).json({
                message: "Invalid webhook signature",
            });
        }

        // Parse JSON only after signature verification
        let event;

        try {
            event = JSON.parse(req.body.toString("utf8"));
        } catch {
            return res.status(400).json({
                message: "Invalid webhook JSON",
            });
        }

        const supportedEvents = [
            "payment.captured",
            "payment.failed",
        ];

        // Ignore valid but unsupported events
        if (!supportedEvents.includes(event.event)) {
            return res.status(200).json({
                message: "Event ignored",
            });
        }

        const gatewayPayment =
            event.payload?.payment?.entity;

        if (
            !gatewayPayment ||
            typeof gatewayPayment.order_id !== "string" ||
            typeof gatewayPayment.id !== "string"
        ) {
            return res.status(400).json({
                message: "Invalid payment event data",
            });
        }

        let webhookRecord;

        // Store event ID to prevent duplicate processing
        try {
            webhookRecord = await WebhookEvent.create({
                eventId,
                eventType: event.event,
                status: "processing",
            });

        } catch (error) {

            if (error.code === 11000) {

                const existingEvent =
                    await WebhookEvent.findOne({ eventId });

                if (existingEvent?.status === "processed") {
                    return res.status(200).json({
                        message: "Duplicate event ignored",
                    });
                }

                // Another request may still be processing this event.
                // Ask Razorpay to retry rather than acknowledge unfinished work.
                return res.status(503).json({
                    message: "Event is still being processed",
                });
            }

            console.error("Webhook event storage failed:", error.message);

            return res.status(503).json({
                message: "Unable to store webhook event",
            });
        }

        try {

            // Find local payment using Razorpay order ID
            const payment = await Payment.findOne({
                gatewayOrderId: gatewayPayment.order_id,
            });

            if (!payment) {
                throw new Error("Matching payment record not found");
            }

            const order = await Order.findById(payment.order);

            if (!order) {
                throw new Error("Matching local order not found");
            }

            // Confirm gateway amount and currency
            if (
                gatewayPayment.amount !== payment.amountPaise ||
                gatewayPayment.currency !== payment.currency ||
                payment.amountPaise !== order.amountPaise ||
                payment.currency !== order.currency
            ) {
                throw new Error("Webhook payment details do not match");
            }

            // Handle successful payment
            if (event.event === "payment.captured") {

                // A captured payment must not be downgraded
                if (
                    payment.status !== "captured" ||
                    payment.gatewayPaymentId === gatewayPayment.id
                ) {
                    payment.gatewayPaymentId = gatewayPayment.id;
                    payment.status = "captured";
                    payment.method = gatewayPayment.method || null;
                    payment.failureReason = null;
                    payment.capturedAt =
                        payment.capturedAt || new Date();

                    await payment.save();
                }

                // Mark order paid and confirm it
                await Order.updateOne(
                    { _id: order._id },
                    {
                        $set: {
                            paymentStatus: "paid",
                        },
                    }
                );

                await Order.updateOne(
                    { _id: order._id, status: "pending" },
                    {
                        $set: {
                            status: "confirmed",
                        },
                    }
                );
            }

            // Handle failed payment
            if (event.event === "payment.failed") {

                // Never downgrade an already captured payment
                if (payment.status !== "captured") {

                    payment.gatewayPaymentId = gatewayPayment.id;
                    payment.status = "failed";
                    payment.method = gatewayPayment.method || null;

                    payment.failureReason =
                        gatewayPayment.error_description ||
                        "Payment failed";

                    await payment.save();
                }
            }

            // Mark event processed only after database updates succeed
            webhookRecord.status = "processed";
            webhookRecord.processedAt = new Date();

            await webhookRecord.save();

            return res.status(200).json({
                message: "Webhook processed successfully",
            });

        } catch (error) {

            console.error("Webhook processing failed:", error.message);

            // Allow a future retry if processing did not complete
            await WebhookEvent.deleteOne({
                _id: webhookRecord._id,
            });

            return res.status(503).json({
                message: "Webhook processing failed",
            });
        }
    }
);


app.use(express.json({
    limit: "100kb",
}));



const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
});

const apiLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 300,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    skip: (req) =>
        req.path === "/health/live" ||
        req.path === "/health/ready",
});

app.use(apiLimiter);


/*=======================================
    for image storage and use
=======================================*/



cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});




const ALLOWED_IMAGE_MIME_TYPES = new Set([
    "image/jpeg",
    "image/png",
    "image/webp",
]);

const uploadImage = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, callback) => {
        if (ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
            return callback(null, true);
        }

        return callback(new Error("Only JPEG, PNG, and WebP images are allowed"));
    },
});


async function validateImageContent(file) {
    const { fileTypeFromBuffer } = await import("file-type");
    const detected = await fileTypeFromBuffer(file.buffer);

    return detected && ["image/jpeg", "image/png", "image/webp"].includes(detected.mime);
}


function uploadToCloudinary(fileBuffer) {
    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
            {
                folder: "service-images",
                resource_type: "image"
            },
            (error, result) => {
                if (error) {
                    reject(error);
                } else {
                    resolve(result);
                }
            }
        );

        stream.end(fileBuffer);
    });
}


/*=======================================
    User Register, login and changing info 
=======================================*/




app.post("/register", authLimiter, async (req, res) => {

    const { name, email, password } = req.body;

    if (
        typeof name !== "string" ||
        !name.trim() ||
        typeof email !== "string" ||
        !email.trim() ||
        typeof password !== "string" ||
        password.length < 8
    ) {
        return res.status(400).json({
            message:
                "Name, email, and password (at least 8 characters) are required",
        });
    }

    const normalizedEmail = email.trim().toLowerCase();

    const existing = await User.findOne({
        email: normalizedEmail
    });

    if (existing) {
        return res.status(409).json({
            message: "An account with this email already exists"
        });
    }

    // Hash the user's password
    const hash = await bcrypt.hash(password, 10);

    // Generate verification token
    const verificationToken = crypto
        .randomBytes(32)
        .toString("hex");

    // Hash verification token for database storage
    const hashedToken = crypto
        .createHash("sha256")
        .update(verificationToken)
        .digest("hex");

    // Create user
    const user = await User.create({
        name: name.trim(),
        email: normalizedEmail,
        password: hash,

        isEmailVerified: false,
        emailVerificationToken: hashedToken,
        emailVerificationExpires: Date.now() + 15 * 60 * 1000
    });

    const apiBaseUrl = (
        process.env.API_BASE_URL ||
        process.env.RENDER_EXTERNAL_URL ||
        ""
    ).replace(/\/+$/, "");

    if (!apiBaseUrl) {
        throw new Error("API_BASE_URL is not configured");
    }

    const verificationUrl =
        `${apiBaseUrl}/verify-email?token=${verificationToken}`;

    await sendEmail({
        to: user.email,
        subject: "Verify your LocalLoop email",
        html: `
        <h2>Welcome to LocalLoop!</h2>
        <p>Please verify your email address by clicking below:</p>
        <a href="${verificationUrl}">Verify Email</a>
        <p>This link expires in 15 minutes.</p>
    `
    });

    return res.status(201).json({
        message: "Registration successful",
        user: {
            id: user._id,
            name: user.name,
            email: user.email
        }
    });

});


app.post("/login", authLimiter, async (req, res) => {

    const { email, password } = req.body;
    if (typeof email !== "string" || typeof password !== "string") {
        return res
            .status(400)
            .json({ message: "Email and password are required" });
    }
    const user = await User.findOne({
        email: email.trim().toLowerCase(),
    }).select("+password");
    if (!user) {
        return res.status(401).json({ message: "Invalid email or password" });
    }
    const matches = await bcrypt.compare(password, user.password);
    if (!matches) {
        return res.status(401).json({ message: "Invalid email or password" });
    }
    if (!user.isEmailVerified) {
        return res.status(403).json({
            message: "Please verify your email before signing in.",
            requiresEmailVerification: true,
        });
    }
    const token = jwt.sign(
        {
            id: user._id.toString(),
            tokenVersion: user.tokenVersion,
        },
        process.env.JWT_SECRET,
        { expiresIn: "1h" }
    );
    return res.json({ message: "Login successful", token });

});

app.get("/me", auth, async (req, res) => {

    const user = await User.findById(req.user.id).select("-password");
    if (!user) return res.status(404).json({ message: "User not found" });
    return res.json({
        user: {
            id: user._id,
            name: user.name,
            email: user.email,
            publicContactEmail: user.publicContactEmail || "",
            createdAt: user.createdAt,
        },
    });

});

app.patch("/me/change/username", auth, async (req, res) => {

    const { name } = req.body;

    if (typeof name !== "string" || name.trim().length < 2 || name.trim().length > 80) {
        return res.status(400).json({
            message: "Name must be between 2 and 80 characters",
        });
    }

    const user = await User.findById(req.user.id);
    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    const newName = name.trim();

    const existing = await User.findOne({
        name: newName,
        _id: { $ne: req.user.id },
    });

    if (existing) {
        return res.status(409).json({ message: "That username is already taken" });
    }

    user.name = newName;
    await user.save();

    return res.json({
        message: "Name updated successfully",
        user: { id: user._id, name: user.name, email: user.email },
    });

});

app.patch("/me/change/password", auth, async (req, res) => {

    const { currentPassword, newPassword } = req.body;

    if (
        typeof currentPassword !== "string" ||
        typeof newPassword !== "string" ||
        newPassword.length < 8
    ) {
        return res.status(400).json({
            message: "Current password and a new password of at least 8 characters are required",
        });
    }

    const user = await User.findById(req.user.id).select("+password");
    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    const matches = await bcrypt.compare(currentPassword, user.password);
    if (!matches) {
        return res.status(401).json({ message: "Current password is incorrect" });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    user.tokenVersion += 1;
    await user.save();

    return res.json({ message: "Password updated successfully" });

});

app.patch("/me/public-contact-email", auth, async (req, res) => {

    const parsed = publicContactEmailSchema.safeParse(req.body);

    if (!parsed.success) {
        return res.status(400).json({
            message: "Enter a valid email address or leave it blank to clear it",
            errors: parsed.error.flatten().fieldErrors,
        });
    }

    const user = await User.findById(req.user.id);

    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    user.publicContactEmail =
        parsed.data.publicContactEmail.trim().toLowerCase() || null;

    await user.save();

    return res.json({
        message: "Public contact email updated successfully",
        user: {
            id: user._id,
            name: user.name,
            publicContactEmail: user.publicContactEmail || "",
        },
    });

});


/*=======================================
    Email Verification
=======================================*/


// Verify email
app.get("/verify-email", async (req, res) => {

    const { token } = req.query;

    if (typeof token !== "string" || !token) {
        return res.status(400).json({
            message: "Verification token is required"
        });
    }

    // Hash received token
    const hashedToken = crypto
        .createHash("sha256")
        .update(token)
        .digest("hex");

    // Find user and verify email atomically
    const user = await User.findOneAndUpdate(
        {
            emailVerificationToken: hashedToken,
            emailVerificationExpires: { $gt: new Date() },
            isEmailVerified: { $ne: true }
        },
        {
            $set: {
                isEmailVerified: true
            },
            $unset: {
                emailVerificationToken: "",
                emailVerificationExpires: ""
            }
        },
        { returnDocument: "after" }
    );

    if (!user) {
        return res.status(400).json({
            message: "Verification link is invalid or expired"
        });
    }

    return res.json({
        message: "Email verified successfully"
    });

});


// Resend verification email
app.post("/resend-verification", authLimiter, async (req, res) => {

    const { email } = req.body;

    if (typeof email !== "string" || !email.trim()) {
        return res.status(400).json({
            message: "Email is required"
        });
    }

    const normalizedEmail = email.trim().toLowerCase();

    // Generate new token
    const verificationToken = crypto
        .randomBytes(32)
        .toString("hex");

    const hashedToken = crypto
        .createHash("sha256")
        .update(verificationToken)
        .digest("hex");

    const now = new Date();

    const cutoff = new Date(
        now.getTime() - 24 * 60 * 60 * 1000
    );

    const expiresAt = new Date(
        now.getTime() + 15 * 60 * 1000
    );

    // Atomically check and update daily resend limit
    const user = await User.findOneAndUpdate(
        {
            email: normalizedEmail,
            isEmailVerified: { $ne: true },

            $expr: {
                $or: [
                    {
                        $lt: [
                            { $ifNull: ["$emailVerificationResendCount", 0] },
                            10
                        ]
                    },
                    {
                        $lte: [
                            {
                                $ifNull: [
                                    "$emailVerificationResendWindowStart",
                                    new Date(0)
                                ]
                            },
                            cutoff
                        ]
                    }
                ]
            }
        },
        [
            {
                $set: {
                    emailVerificationResendCount: {
                        $cond: [
                            {
                                $lte: [
                                    {
                                        $ifNull: [
                                            "$emailVerificationResendWindowStart",
                                            new Date(0)
                                        ]
                                    },
                                    cutoff
                                ]
                            },
                            1,
                            {
                                $add: [
                                    {
                                        $ifNull: [
                                            "$emailVerificationResendCount",
                                            0
                                        ]
                                    },
                                    1
                                ]
                            }
                        ]
                    },

                    emailVerificationResendWindowStart: {
                        $cond: [
                            {
                                $lte: [
                                    {
                                        $ifNull: [
                                            "$emailVerificationResendWindowStart",
                                            new Date(0)
                                        ]
                                    },
                                    cutoff
                                ]
                            },
                            "$$NOW",
                            "$emailVerificationResendWindowStart"
                        ]
                    },

                    emailVerificationToken: hashedToken,
                    emailVerificationExpires: expiresAt
                }
            }
        ],
        { returnDocument: "after" }
    );

    // Send email only if an eligible user was found
    if (user) {

        const baseUrl = (
            process.env.API_BASE_URL ||
            `http://localhost:${process.env.PORT || 3000}`
        ).replace(/\/+$/, "");

        const verificationUrl =
            `${baseUrl}/verify-email?token=${verificationToken}`;

        try {

            await sendEmail({
                to: user.email,
                subject: "Verify your LocalLoop email",
                html: `
                    <h2>LocalLoop Email Verification</h2>

                    <p>Click below to verify your email:</p>

                    <a href="${verificationUrl}">
                        Verify Email
                    </a>

                    <p>This link expires in 15 minutes.</p>
                `
            });

        } catch (error) {

            console.error("Verification email failed:", error);

            return res.status(500).json({
                message: "Unable to send verification email"
            });

        }
    }

    return res.status(200).json({
        message:
            "If an unverified account exists and is eligible, a verification email will be sent."
    });

});


/*=======================================
    Account Logout and deletetion
=======================================*/


app.post("/logout", auth, async (req, res) => {

    await User.updateOne(
        { _id: req.user.id },
        { $inc: { tokenVersion: 1 } }
    );

    return res.json({ message: "Logged out successfully" });

});

app.delete("/me", auth, async (req, res) => {

    const user = await User.findById(req.user.id);

    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    const services = await Service.find({ owner: user._id })
        .select("imagePublicId")
        .lean();

    const publicIds = [
        ...new Set(
            services
                .map((service) => service.imagePublicId)
                .filter(Boolean)
        ),
    ];

    const failedImages = [];

    for (const publicId of publicIds) {
        try {
            const result = await cloudinary.uploader.destroy(publicId, {
                resource_type: "image",
            });

            // Cloudinary can return "error" without throwing.
            if (result.result !== "ok" && result.result !== "not found") {
                failedImages.push({
                    publicId,
                    lastError: `Cloudinary result: ${result.result}`,
                });
            }
        } catch (err) {
            failedImages.push({
                publicId,
                lastError: err.message || "Cloudinary deletion failed",
            });
        }
    }

    // Save retry records before deleting the service records and account.
    if (failedImages.length > 0) {
        await ImageCleanup.bulkWrite(
            failedImages.map(({ publicId, lastError }) => ({
                updateOne: {
                    filter: { publicId },
                    update: {
                        $set: { lastError },
                        $setOnInsert: { publicId },
                        $inc: { attempts: 1 },
                    },
                    upsert: true,
                },
            }))
        );
    }

    await Service.deleteMany({ owner: user._id });
    await user.deleteOne();

    return res.json({
        message: "Account and services deleted",
        imagesPendingCleanup: failedImages.length,
    });

});


async function queueImageCleanup(publicId, errorMessage) {
    if (!publicId) return;

    await ImageCleanup.updateOne(
        { publicId },
        {
            $set: { lastError: errorMessage || "Cloudinary deletion failed" },
            $setOnInsert: { publicId },
            $inc: { attempts: 1 },
        },
        { upsert: true }
    );
}

/*=======================================
    Services
=======================================*/

app.get("/services", async (req, res) => {
    const limit = Math.min(
        50,
        Math.max(1, parseInt(req.query.limit, 10) || 10)
    );

    const search =
        typeof req.query.search === "string" ? req.query.search.trim() : "";

    const location =
        typeof req.query.location === "string" ? req.query.location.trim() : "";

    const category =
        typeof req.query.category === "string" ? req.query.category.trim() : "";

    // Build the existing filters
    const conditions = [];

    if (search) {
        const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

        conditions.push({
            $or: [
                { name: { $regex: escapedSearch, $options: "i" } },
                { description: { $regex: escapedSearch, $options: "i" } },
                { category: { $regex: escapedSearch, $options: "i" } },
                { location: { $regex: escapedSearch, $options: "i" } },
            ],
        });
    }

    if (location) {
        const escapedLocation = location.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

        conditions.push({
            location: { $regex: escapedLocation, $options: "i" },
        });
    }

    if (category) {
        const escapedCategory = category.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

        conditions.push({
            category: { $regex: `^${escapedCategory}$`, $options: "i" },
        });
    }

    // Decode and validate the cursor
    let cursorDate;
    let cursorId;

    if (req.query.cursor) {
        try {
            if (
                typeof req.query.cursor !== "string" ||
                req.query.cursor.length > 512
            ) {
                throw new Error("Invalid cursor");
            }

            const decoded = JSON.parse(
                Buffer.from(req.query.cursor, "base64url").toString("utf8")
            );

            cursorDate = new Date(decoded.createdAt);
            cursorId = decoded.id;

            if (
                Number.isNaN(cursorDate.getTime()) ||
                !mongoose.isValidObjectId(cursorId)
            ) {
                throw new Error("Invalid cursor");
            }
        } catch {
            return res.status(400).json({
                message: "Invalid pagination cursor",
            });
        }

        // Find services older than the last service,
        // or with the same timestamp and a smaller _id.
        conditions.push({
            $or: [
                { createdAt: { $lt: cursorDate } },
                {
                    createdAt: cursorDate,
                    _id: { $lt: cursorId },
                },
            ],
        });
    }

    const filter = conditions.length ? { $and: conditions } : {};

    // Fetch one extra document to determine whether another page exists
    const services = await Service.find(filter)
        .sort({ createdAt: -1, _id: -1 })
        .limit(limit + 1)
        .populate("owner", "name publicContactEmail");

    const hasMore = services.length > limit;

    if (hasMore) {
        services.pop();
    }

    // Create the next cursor from the last returned service
    let nextCursor = null;

    if (hasMore && services.length > 0) {
        const lastService = services[services.length - 1];

        nextCursor = Buffer.from(
            JSON.stringify({
                createdAt: lastService.createdAt.toISOString(),
                id: lastService._id.toString(),
            })
        ).toString("base64url");
    }

    return res.json({
        services,
        pagination: {
            limit,
            hasMore,
            nextCursor,
        },
    });
});


app.get("/services/stats", async (req, res) => {

    const result = await Service.aggregate([

        {
            $facet: {

                // Overall service statistics
                summary: [
                    {
                        $group: {
                            _id: null,

                            totalServices: {
                                $sum: 1
                            },

                            averagePrice: {
                                $avg: "$price"
                            },

                            highestPrice: {
                                $max: "$price"
                            },

                            lowestPrice: {
                                $min: "$price"
                            }
                        }
                    },
                    {
                        $project: {
                            _id: 0,
                            totalServices: 1,
                            averagePrice: {
                                $round: ["$averagePrice", 2]
                            },
                            highestPrice: 1,
                            lowestPrice: 1
                        }
                    }
                ],

                // Category-wise statistics
                categories: [
                    {
                        $group: {
                            _id: "$category",

                            totalServices: {
                                $sum: 1
                            },

                            averagePrice: {
                                $avg: "$price"
                            }
                        }
                    },
                    {
                        $sort: {
                            totalServices: -1
                        }
                    },
                    {
                        $project: {
                            _id: 0,
                            category: "$_id",
                            totalServices: 1,
                            averagePrice: {
                                $round: ["$averagePrice", 2]
                            }
                        }
                    }
                ]

            }
        }

    ]);

    const statistics = result[0];

    return res.json({

        summary: statistics.summary[0] || {
            totalServices: 0,
            averagePrice: 0,
            highestPrice: 0,
            lowestPrice: 0
        },

        categories: statistics.categories

    });

});


app.get("/services/:id", async (req, res) => {

    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ message: "Invalid service ID" });
    }

    const service = await Service.findById(req.params.id)
        .populate("owner", "name publicContactEmail");

    if (!service) {
        return res.status(404).json({ message: "Service not found" });
    }

    return res.json({ service });

});


app.get("/me/services", auth, async (req, res) => {

    const services = await Service.find({ owner: req.user.id })
        .sort({ createdAt: -1 })
        .populate("owner", "name publicContactEmail");

    return res.json({ services });

});


/*=======================================
    Fvourite Services
=======================================*/


// List the signed-in user's favorites
app.get("/me/favorites", auth, async (req, res) => {

    const user = await User.findById(req.user.id)
        .select("favorites")
        .populate({
            path: "favorites",
            populate: {
                path: "owner",
                select: "name publicContactEmail",
            },
        });

    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    return res.json({ favorites: user.favorites });

});

// Add a service to favorites
app.post("/me/favorites/:serviceId", auth, async (req, res) => {

    const { serviceId } = req.params;

    if (!mongoose.isValidObjectId(serviceId)) {
        return res.status(400).json({ message: "Invalid service ID" });
    }

    const [user, service] = await Promise.all([
        User.findById(req.user.id),
        Service.findById(serviceId),
    ]);

    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }
    if (!service) {
        return res.status(404).json({ message: "Service not found" });
    }

    const alreadyFavorite = user.favorites.some(
        (id) => id.toString() === serviceId
    );

    if (!alreadyFavorite) {
        user.favorites.push(service._id);
        await user.save();
    }

    return res.json({ message: "Added to favorites" });

});

// Remove a service from favorites
app.delete("/me/favorites/:serviceId", auth, async (req, res) => {

    const { serviceId } = req.params;

    if (!mongoose.isValidObjectId(serviceId)) {
        return res.status(400).json({ message: "Invalid service ID" });
    }

    const user = await User.findById(req.user.id).select("favorites");

    if (!user) {
        return res.status(404).json({ message: "User not found" });
    }

    user.favorites = user.favorites.filter(
        (id) => id.toString() !== serviceId
    );
    await user.save();

    return res.json({ message: "Removed from favorites" });

});

/*=======================================
    Adding Services 
=======================================*/

const SERVICE_CATEGORIES = [
    "Home Services",
    "Cleaning",
    "Repairs & Maintenance",
    "Beauty & Wellness",
    "Education & Tutoring",
    "Technology",
    "Events",
    "Transportation",
    "Pet Care",
    "Professional Services",
];

app.post("/services", auth, uploadImage.single("image"), async (req, res) => {

    const parsed = serviceSchema.safeParse(req.body);

    if (!parsed.success) {
        return res.status(400).json({
            message: "Invalid service data",
            errors: parsed.error.issues.map((issue) => ({
                field: issue.path.join("."),
                message: issue.message,
            })),
        });
    }

    const { name, description, price, category, location, contactPhone } = parsed.data;
    const selectedCategory = SERVICE_CATEGORIES.find(
        (item) => item.toLowerCase() === category.toLowerCase()
    );

    if (!selectedCategory) {
        return res.status(400).json({
            message: "Invalid category",
            allowedCategories: SERVICE_CATEGORIES,
        });
    }

    let image = "";
    let imagePublicId = "";

    if (req.file) {
        if (
            !process.env.CLOUDINARY_CLOUD_NAME ||
            !process.env.CLOUDINARY_API_KEY ||
            !process.env.CLOUDINARY_API_SECRET
        ) {
            return res.status(500).json({ message: "Image uploads are not configured" });
        }

        if (!(await validateImageContent(req.file))) {
            return res.status(400).json({
                message: "Image content must be JPEG, PNG, or WebP",
            });
        }

        const uploadedImage = await uploadToCloudinary(req.file.buffer);
        image = uploadedImage.secure_url;
        imagePublicId = uploadedImage.public_id;
    }

    const service = await Service.create({
        name,
        description,
        price,
        image,
        imagePublicId,
        category: selectedCategory,
        location,
        contactPhone: contactPhone || "",
        owner: req.user.id,
    });

    await service.populate("owner", "name publicContactEmail");

    return res.status(201).json({
        message: "Service created successfully",
        service,
    });

});

/*=======================================
    Editing Services
=======================================*/


app.patch("/services/:id", auth, uploadImage.single("image"), async (req, res) => {

    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ message: "Invalid service ID" });
    }

    const service = await Service.findById(req.params.id);

    if (!service) {
        return res.status(404).json({ message: "Service not found" });
    }

    if (service.owner.toString() !== req.user.id) {
        return res.status(403).json({
            message: "You can only edit your own services",
        });
    }

    const { name, description, price, category, location, contactPhone } = req.body;

    if (name !== undefined) {
        if (
            typeof name !== "string" ||
            name.trim().length < 2 ||
            name.trim().length > 100
        ) {
            return res.status(400).json({
                message: "Name must be 2–100 characters",
            });
        }
        service.name = name.trim();
    }

    if (description !== undefined) {
        if (
            typeof description !== "string" ||
            !description.trim() ||
            description.trim().length > 2000
        ) {
            return res.status(400).json({
                message: "Description is required and must be at most 2000 characters",
            });
        }
        service.description = description.trim();
    }

    if (price !== undefined) {
        const parsedPrice = Number(price);

        if (price === "" || !Number.isFinite(parsedPrice) || parsedPrice < 0) {
            return res.status(400).json({
                message: "Price must be a number greater than or equal to 0",
            });
        }

        service.price = parsedPrice;
    }

    if (contactPhone !== undefined) {
        if (typeof contactPhone !== "string" || contactPhone.trim().length > 30) {
            return res.status(400).json({
                message: "Contact phone must be at most 30 characters",
            });
        }

        service.contactPhone = contactPhone.trim();
    }
    if (category !== undefined) {
        const categories = [
            "Home Services",
            "Cleaning",
            "Repairs & Maintenance",
            "Beauty & Wellness",
            "Education & Tutoring",
            "Technology",
            "Events",
            "Transportation",
            "Pet Care",
            "Professional Services",
        ];

        const selectedCategory =
            typeof category === "string"
                ? categories.find(
                    (item) =>
                        item.toLowerCase() === category.trim().toLowerCase()
                )
                : null;

        if (!selectedCategory) {
            return res.status(400).json({
                message: "Invalid category",
                allowedCategories: categories,
            });
        }

        service.category = selectedCategory;
    }

    if (location !== undefined) {
        if (
            typeof location !== "string" ||
            !location.trim() ||
            location.trim().length > 150
        ) {
            return res.status(400).json({
                message: "Location is required and must be at most 150 characters",
            });
        }
        service.location = location.trim();
    }

    let oldImagePublicId = "";

    if (req.file) {
        if (
            !process.env.CLOUDINARY_CLOUD_NAME ||
            !process.env.CLOUDINARY_API_KEY ||
            !process.env.CLOUDINARY_API_SECRET
        ) {
            return res.status(500).json({
                message: "Image uploads are not configured",
            });
        }

        if (!(await validateImageContent(req.file))) {
            return res.status(400).json({
                message: "Image content must be JPEG, PNG, or WebP",
            });
        }

        oldImagePublicId = service.imagePublicId;

        const uploadedImage = await uploadToCloudinary(req.file.buffer);
        service.image = uploadedImage.secure_url;
        service.imagePublicId = uploadedImage.public_id;
    }

    await service.save();

    // Delete the old image only after the new service data has saved.
    if (oldImagePublicId) {
        try {
            await cloudinary.uploader.destroy(oldImagePublicId, {
                resource_type: "image",
            });
        } catch (imageError) {
            console.error("Old Cloudinary image deletion failed:", imageError.message);
            await queueImageCleanup(oldImagePublicId, imageError.message);
        }
    }

    await service.populate("owner", "name publicContactEmail");

    return res.json({
        message: "Service updated successfully",
        service,
    });

});

/*=======================================
    Deleting Services
=======================================*/



app.delete("/services/:id", auth, async (req, res) => {

    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ message: "Invalid service ID" });
    }

    const service = await Service.findById(req.params.id);

    if (!service) {
        return res.status(404).json({ message: "Service not found" });
    }

    if (service.owner.toString() !== req.user.id) {
        return res.status(403).json({
            message: "You can only delete your own services",
        });
    }

    // Start MongoDB session
    const session = await mongoose.startSession();

    try {
        // Run both database operations in one transaction
        await session.withTransaction(async () => {

            await User.updateMany(
                { favorites: service._id },
                { $pull: { favorites: service._id } },
                { session }
            );

            await Service.deleteOne(
                { _id: service._id, owner: req.user.id },
                { session }
            );

        });

    } finally {
        await session.endSession();
    }

    // Cloudinary cleanup happens after the transaction commits
    if (service.imagePublicId) {
        try {
            const result = await cloudinary.uploader.destroy(
                service.imagePublicId,
                { resource_type: "image" }
            );

            if (result.result !== "ok" && result.result !== "not found") {
                await queueImageCleanup(
                    service.imagePublicId,
                    `Cloudinary result: ${result.result}`
                );
            }

        } catch (imageError) {
            console.error("Cloudinary image deletion failed:", imageError.message);

            await queueImageCleanup(
                service.imagePublicId,
                imageError.message
            );
        }
    }

    return res.json({ message: "Service deleted successfully" });

});


/*=======================================
    Payment Order Creation
=======================================*/

app.post("/payments/create-order", auth, async (req, res) => {

    const { serviceId } = req.body;

    // Validate service ID
    if (
        typeof serviceId !== "string" ||
        !mongoose.isValidObjectId(serviceId)
    ) {
        return res.status(400).json({
            message: "A valid service ID is required",
        });
    }

    // Find service in database
    const service = await Service.findById(serviceId);

    if (!service) {
        return res.status(404).json({
            message: "Service not found",
        });
    }

    // Prevent provider from purchasing their own service
    if (service.owner.toString() === req.user.id) {
        return res.status(403).json({
            message: "You cannot purchase your own service",
        });
    }

    // Convert rupees into paise
    const amountPaise = Math.round(
        Number(service.price) * 100
    );

    if (
        !Number.isSafeInteger(amountPaise) ||
        amountPaise < 100
    ) {
        return res.status(400).json({
            message: "Invalid service price",
        });
    }

    // Create local order
    const order = await Order.create({
        customer: req.user.id,
        service: service._id,
        provider: service.owner,

        serviceSnapshot: {
            name: service.name,
            category: service.category,
            location: service.location,
        },

        amountPaise,
        currency: "INR",
    });

    try {

        // Create order with Razorpay
        const razorpayOrder = await razorpay.orders.create({
            amount: amountPaise,
            currency: "INR",
            receipt: order._id.toString(),

            notes: {
                localOrderId: order._id.toString(),
                serviceId: service._id.toString(),
                customerId: req.user.id,
            },
        });

        // Save payment record
        const payment = await Payment.create({
            order: order._id,
            customer: req.user.id,
            amountPaise,
            currency: "INR",
            gateway: "razorpay",
            gatewayOrderId: razorpayOrder.id,
        });

        return res.status(201).json({
            message: "Payment order created successfully",

            order: {
                id: order._id,
                amountPaise: order.amountPaise,
                currency: order.currency,
                status: order.status,
                paymentStatus: order.paymentStatus,
            },

            payment: {
                id: payment._id,
                razorpayOrderId: razorpayOrder.id,
                amount: razorpayOrder.amount,
                currency: razorpayOrder.currency,
                status: payment.status,
                keyId: process.env.RAZORPAY_KEY_ID,
            },
        });

    } catch (error) {

        console.error("Payment order creation failed:", {
            name: error?.name,
            message: error?.message,
            statusCode: error?.statusCode,
            code: error?.error?.code,
            description: error?.error?.description,
            field: error?.error?.field,
            source: error?.error?.source,
            reason: error?.error?.reason,
        });

        await Order.findByIdAndDelete(order._id);

        return res.status(502).json({
            message: "Unable to initialize payment",
        });
    }

});



app.post("/payments/verify", auth, async (req, res) => {

    const {
        razorpay_order_id,
        razorpay_payment_id,
        razorpay_signature,
    } = req.body;

    // Validate request data
    if (
        typeof razorpay_order_id !== "string" ||
        typeof razorpay_payment_id !== "string" ||
        typeof razorpay_signature !== "string" ||
        !/^[a-f0-9]{64}$/i.test(razorpay_signature)
    ) {
        return res.status(400).json({
            message: "Invalid payment verification data",
        });
    }

    // Find payment belonging to the logged-in customer
    const payment = await Payment.findOne({
        gatewayOrderId: razorpay_order_id,
        customer: req.user.id,
    });

    if (!payment) {
        return res.status(404).json({
            message: "Payment record not found",
        });
    }

    const order = await Order.findOne({
        _id: payment.order,
        customer: req.user.id,
    });

    if (!order) {
        return res.status(404).json({
            message: "Order not found",
        });
    }

    // Verify Razorpay checkout signature
    const expectedSignature = crypto
        .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
        .update(`${payment.gatewayOrderId}|${razorpay_payment_id}`)
        .digest("hex");

    const expectedBuffer = Buffer.from(expectedSignature, "hex");
    const receivedBuffer = Buffer.from(razorpay_signature, "hex");

    if (
        expectedBuffer.length !== receivedBuffer.length ||
        !crypto.timingSafeEqual(expectedBuffer, receivedBuffer)
    ) {
        return res.status(400).json({
            message: "Invalid payment signature",
        });
    }

    // Do not attach a different payment ID to an active payment
    if (
        payment.gatewayPaymentId &&
        payment.gatewayPaymentId !== razorpay_payment_id &&
        payment.status !== "failed"
    ) {
        return res.status(409).json({
            message: "A different payment is already associated with this order",
        });
    }

    // Fetch actual payment details from Razorpay
    let gatewayPayment;

    try {
        gatewayPayment = await razorpay.payments.fetch(
            razorpay_payment_id
        );
    } catch (error) {
        console.error("Razorpay payment fetch failed:", error.message);

        return res.status(502).json({
            message: "Unable to verify payment with payment gateway",
        });
    }

    // Verify gateway response against our database
    if (
        gatewayPayment.id !== razorpay_payment_id ||
        gatewayPayment.order_id !== payment.gatewayOrderId ||
        gatewayPayment.amount !== payment.amountPaise ||
        gatewayPayment.currency !== payment.currency ||
        payment.amountPaise !== order.amountPaise ||
        payment.currency !== order.currency
    ) {
        return res.status(400).json({
            message: "Payment details do not match",
        });
    }

    // Accept only known payment states
    if (
        !["authorized", "captured", "failed"].includes(
            gatewayPayment.status
        )
    ) {
        return res.status(409).json({
            message: "Payment is not in a verifiable state",
        });
    }

    // Never downgrade an already captured payment
    if (payment.status === "captured") {
        if (payment.gatewayPaymentId !== razorpay_payment_id) {
            return res.status(409).json({
                message: "Payment is already captured with another payment ID",
            });
        }

        // Repair order status if an earlier update was interrupted
        await Order.updateOne(
            { _id: order._id, paymentStatus: { $ne: "paid" } },
            {
                $set: {
                    paymentStatus: "paid",
                },
            }
        );

        await Order.updateOne(
            { _id: order._id, status: "pending" },
            {
                $set: {
                    status: "confirmed",
                },
            }
        );

        return res.status(200).json({
            message: "Payment already verified",
            paymentStatus: "captured",
            orderStatus: "confirmed",
        });
    }

    // Update payment record
    payment.gatewayPaymentId = razorpay_payment_id;
    payment.status = gatewayPayment.status;
    payment.method = gatewayPayment.method || null;

    payment.failureReason =
        gatewayPayment.status === "failed"
            ? gatewayPayment.error_description || "Payment failed"
            : null;

    if (gatewayPayment.status === "captured") {
        payment.capturedAt = payment.capturedAt || new Date();
    }

    await payment.save();

    // Confirm the order only after successful capture
    if (gatewayPayment.status === "captured") {

        await Order.updateOne(
            { _id: order._id },
            {
                $set: {
                    paymentStatus: "paid",
                },
            }
        );

        await Order.updateOne(
            { _id: order._id, status: "pending" },
            {
                $set: {
                    status: "confirmed",
                },
            }
        );
    }

    return res.status(200).json({
        message: "Payment verification completed",
        paymentStatus: payment.status,
        orderStatus: gatewayPayment.status === "captured"
            ? "confirmed"
            : order.status,
    });

});




app.get("/", (req, res) => {
    res.send("API is running");
});

// Load OpenAPI documentation
const openApiDocument = YAML.parse(
    fs.readFileSync(
        path.join(__dirname, "docs", "openapi.yaml"),
        "utf8"
    )
);

// Swagger documentation route
app.use(
    "/api-docs",
    swaggerUi.serve,
    swaggerUi.setup(openApiDocument)
);

app.get("/health/live", (req, res) => {
    return res.status(200).json({
        status: "alive",
        timestamp: new Date().toISOString(),
    });
});

app.get("/health/ready", (req, res) => {
    const databaseReady =
        mongoose.connection.readyState === 1;

    if (!databaseReady) {
        return res.status(503).json({
            status: "not_ready",
            database: "disconnected",
        });
    }

    return res.status(200).json({
        status: "ready",
        database: "connected",
        timestamp: new Date().toISOString(),
    });
});

// Centralized error handling — must come after all routes
app.use(errorHandler);

// Export the configured app
module.exports = app;

