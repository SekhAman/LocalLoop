
const mongoose = require("mongoose");

const paymentSchema = new mongoose.Schema(
    {
        order: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Order",
            required: true,
        },

        customer: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },

        amountPaise: {
            type: Number,
            required: true,
            min: 1,
            validate: Number.isInteger,
        },

        currency: {
            type: String,
            default: "INR",
            enum: ["INR"],
        },

        gateway: {
            type: String,
            enum: ["razorpay"],
            default: "razorpay",
        },

        gatewayOrderId: {
            type: String,
            required: true,
            unique: true,
        },

        gatewayPaymentId: {
            type: String,
            default: null,
        },

        status: {
            type: String,
            enum: [
                "created",
                "authorized",
                "captured",
                "failed",
                "refunded",
            ],
            default: "created",
        },

        method: {
            type: String,
            default: null,
        },

        failureReason: {
            type: String,
            default: null,
        },

        capturedAt: {
            type: Date,
            default: null,
        },

        refundedAt: {
            type: Date,
            default: null,
        },
    },
    { timestamps: true }
);

paymentSchema.index({ order: 1, createdAt: -1 });
paymentSchema.index(
    { gatewayPaymentId: 1 },
    {
        unique: true,
        partialFilterExpression: {
            gatewayPaymentId: { $type: "string" },
        },
    }
);

module.exports =
    mongoose.models.Payment ||
    mongoose.model("Payment", paymentSchema);
