
import { describe, it, expect } from "vitest";
import request from "supertest";
import crypto from "node:crypto";

import app from "../app.js";
import User from "../models/user.js";
import Service from "../models/service.js";
import Order from "../models/order.js";
import Payment from "../models/payment.js";
import WebhookEvent from "../models/webhookEvent.js";

const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

function createSignature(rawBody) {
    return crypto
        .createHmac("sha256", webhookSecret)
        .update(rawBody)
        .digest("hex");
}

async function createPaymentFixture() {
    const customer = await User.create({
        name: "Webhook Customer",
        email: "webhook-customer@example.com",
        password: "test-password",
    });

    const provider = await User.create({
        name: "Webhook Provider",
        email: "webhook-provider@example.com",
        password: "test-password",
    });

    const service = await Service.create({
        name: "Test Service",
        description: "Service for webhook testing",
        price: 500,
        category: "Testing",
        location: "Abu Road",
        owner: provider._id,
    });

    const order = await Order.create({
        customer: customer._id,
        service: service._id,
        provider: provider._id,
        serviceSnapshot: {
            name: service.name,
            category: service.category,
            location: service.location,
        },
        amountPaise: 50000,
        currency: "INR",
    });

    const payment = await Payment.create({
        order: order._id,
        customer: customer._id,
        amountPaise: 50000,
        currency: "INR",
        gateway: "razorpay",
        gatewayOrderId: "order_test_123",
    });

    return { order, payment };
}

function createWebhookBody(eventName, paymentId) {
    return Buffer.from(JSON.stringify({
        entity: "event",
        event: eventName,
        payload: {
            payment: {
                entity: {
                    id: paymentId,
                    order_id: "order_test_123",
                    amount: 50000,
                    currency: "INR",
                    method: "card",
                },
            },
        },
    }));
}

async function sendWebhook(rawBody, eventId, signature) {
    return request(app)
        .post("/webhooks/razorpay")
        .set("Content-Type", "application/json")
        .set("X-Razorpay-Signature", signature)
        .set("x-razorpay-event-id", eventId)
        .send(rawBody.toString("utf8"));
}

describe("Razorpay webhooks", () => {

    it("should reject an invalid webhook signature", async () => {
        const rawBody = createWebhookBody(
            "payment.captured",
            "pay_invalid"
        );

        const response = await sendWebhook(
            rawBody,
            "event_invalid_signature",
            "a".repeat(64)
        );

        expect(response.status).toBe(400);

        expect(
            await WebhookEvent.countDocuments({})
        ).toBe(0);
    });


    it("should mark the order paid after a captured payment", async () => {
        const { order, payment } = await createPaymentFixture();

        const rawBody = createWebhookBody(
            "payment.captured",
            "pay_captured_123"
        );

        const signature = createSignature(rawBody);

        const response = await sendWebhook(
            rawBody,
            "event_captured_123",
            signature
        );

        console.log("Webhook response:", response.status, response.body);

        expect(response.status).toBe(200);

        const updatedPayment = await Payment.findById(payment._id);
        const updatedOrder = await Order.findById(order._id);

        expect(updatedPayment.status).toBe("captured");
        expect(updatedPayment.gatewayPaymentId).toBe(
            "pay_captured_123"
        );

        expect(updatedOrder.paymentStatus).toBe("paid");
        expect(updatedOrder.status).toBe("confirmed");

        const savedEvent = await WebhookEvent.findOne({
            eventId: "event_captured_123",
        });

        expect(savedEvent.status).toBe("processed");
    });


    it("should ignore duplicate webhook events", async () => {
        const { payment } = await createPaymentFixture();

        const rawBody = createWebhookBody(
            "payment.captured",
            "pay_captured_456"
        );

        const signature = createSignature(rawBody);

        const firstResponse = await sendWebhook(
            rawBody,
            "event_duplicate_123",
            signature
        );

        const secondResponse = await sendWebhook(
            rawBody,
            "event_duplicate_123",
            signature
        );

        expect(firstResponse.status).toBe(200);
        expect(secondResponse.status).toBe(200);

        expect(secondResponse.body.message).toBe(
            "Duplicate event ignored"
        );

        expect(
            await WebhookEvent.countDocuments({
                eventId: "event_duplicate_123",
            })
        ).toBe(1);

        expect(
            (await Payment.findById(payment._id)).status
        ).toBe("captured");
    });


    it("should not downgrade a captured payment after a failed event", async () => {
        const { payment } = await createPaymentFixture();

        const capturedBody = createWebhookBody(
            "payment.captured",
            "pay_captured_789"
        );

        const capturedSignature = createSignature(capturedBody);

        await sendWebhook(
            capturedBody,
            "event_capture_789",
            capturedSignature
        );

        const failedBody = createWebhookBody(
            "payment.failed",
            "pay_failed_789"
        );

        const failedSignature = createSignature(failedBody);

        const failedResponse = await sendWebhook(
            failedBody,
            "event_failed_789",
            failedSignature
        );

        expect(failedResponse.status).toBe(200);

        const updatedPayment = await Payment.findById(payment._id);

        expect(updatedPayment.status).toBe("captured");
        expect(updatedPayment.gatewayPaymentId).toBe(
            "pay_captured_789"
        );
    });

});
