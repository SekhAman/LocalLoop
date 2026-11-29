
const mongoose = require("mongoose");

const webhookEventSchema = new mongoose.Schema(
    {
        eventId: {
            type: String,
            required: true,
            unique: true,
        },

        eventType: {
            type: String,
            required: true,
        },

        status: {
            type: String,
            enum: ["processing", "processed"],
            default: "processing",
        },

        processedAt: {
            type: Date,
            default: null,
        },
    },
    { timestamps: true }
);

module.exports =
    mongoose.models.WebhookEvent ||
    mongoose.model("WebhookEvent", webhookEventSchema);
