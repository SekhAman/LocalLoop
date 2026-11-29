
require("dotenv").config();

import { beforeAll, afterEach, afterAll } from "vitest";

const mongoose = require("mongoose");

const User = require("../models/user");
const Service = require("../models/service");
const ImageCleanup = require("../models/ImageCleanup");
const Order = require("../models/order");
const Payment = require("../models/payment");
const WebhookEvent = require("../models/webhookEvent");

const testDatabase = process.env.MONGO_URI_TEST;

if (!testDatabase) {
    throw new Error("MONGO_URI_TEST is missing from .env");
}

if (!testDatabase.includes("localloop_test")) {
    throw new Error("Refusing to run tests against a non-test database");
}

process.env.JWT_SECRET ||= "localloop-test-secret";

process.env.RAZORPAY_WEBHOOK_SECRET ||= "localloop-test-webhook-secret";


beforeAll(async () => {
    await mongoose.connect(testDatabase);

    console.log("Test MongoDB host:", mongoose.connection.host);
    console.log(
        "Test MongoDB topology:",
        mongoose.connection.client.topology.description.type
    );
});

afterEach(async () => {
    await Promise.all([
        User.deleteMany({}),
        Service.deleteMany({}),
        ImageCleanup.deleteMany({}),
        Order.deleteMany({}),
        Payment.deleteMany({}),
        WebhookEvent.deleteMany({}),
    ]);
});

afterAll(async () => {
    await mongoose.connection.close();
});
