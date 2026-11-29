
const mongoose = require("mongoose");

const orderSchema = new mongoose.Schema(
    {
        customer: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },

        service: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Service",
            required: true,
        },

        provider: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "User",
            required: true,
        },

        // Snapshot of service information at booking time
        serviceSnapshot: {
            name: {
                type: String,
                required: true,
            },
            category: {
                type: String,
                required: true,
            },
            location: {
                type: String,
                required: true,
            },
        },

        // Amount stored in paise (₹500 = 50000 paise)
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

        status: {
            type: String,
            enum: [
                "pending",
                "confirmed",
                "cancelled",
                "completed",
            ],
            default: "pending",
        },

        paymentStatus: {
            type: String,
            enum: [
                "pending",
                "paid",
                "partially_refunded",
                "refunded",
            ],
            default: "pending",
        },
    },
    { timestamps: true }
);

orderSchema.index({ customer: 1, createdAt: -1 });
orderSchema.index({ provider: 1, createdAt: -1 });

module.exports =
    mongoose.models.Order ||
    mongoose.model("Order", orderSchema);
