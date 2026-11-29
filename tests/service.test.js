
import { describe, it, expect } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

import app from "../app.js";
import User from "../models/user.js";


// Helper: create user and authentication token
async function createUser(name, email) {

    const password = await bcrypt.hash("password123", 10);

    const user = await User.create({
        name,
        email,
        password,
    });

    const token = jwt.sign(
        {
            id: user._id.toString(),
            tokenVersion: user.tokenVersion,
        },
        process.env.JWT_SECRET,
        { expiresIn: "1h" }
    );

    return { user, token };
}


// Reusable service data
const serviceData = {
    name: "Home Cleaning",
    description: "Professional home cleaning service",
    price: "500",
    category: "Cleaning",
    location: "Abu Road",
    contactPhone: "9876543210",
};


// POST /services tests
describe("POST /services", () => {

    it("should reject requests without authentication", async () => {

        const response = await request(app)
            .post("/services")
            .send(serviceData);

        expect(response.status).toBe(401);
    });


    it("should reject invalid service data", async () => {

        const { token } = await createUser(
            "Service Owner",
            "owner@example.com"
        );

        const response = await request(app)
            .post("/services")
            .set("Authorization", `Bearer ${token}`)
            .send({
                ...serviceData,
                name: "",
            });

        expect(response.status).toBe(400);
    });


    it("should create a new service", async () => {

        const { user, token } = await createUser(
            "Service Owner",
            "owner@example.com"
        );

        const response = await request(app)
            .post("/services")
            .set("Authorization", `Bearer ${token}`)
            .send(serviceData);

        expect(response.status).toBe(201);
        expect(response.body.service.name).toBe("Home Cleaning");
        expect(response.body.service.owner._id).toBe(user._id.toString());
    });


    it("should reject an invalid service category", async () => {

        const { token } = await createUser(
            "Service Owner",
            "owner@example.com"
        );

        const response = await request(app)
            .post("/services")
            .set("Authorization", `Bearer ${token}`)
            .send({
                ...serviceData,
                category: "Invalid Category"
            });

        expect(response.status).toBe(400);

        expect(response.body.message).toBe("Invalid category");
    });


    it("should reject missing service information", async () => {

        const { token } = await createUser(
            "Service Owner",
            "owner@example.com"
        );

        const response = await request(app)
            .post("/services")
            .set("Authorization", `Bearer ${token}`)
            .send({
                ...serviceData,
                description: ""
            });

        expect(response.status).toBe(400);

        expect(response.body.message).toBe("Invalid service data");

        expect(response.body.errors[0].field).toBe("description");
    });


});


// GET /me/services tests
describe("GET /me/services", () => {

    it("should return only the logged-in user's services", async () => {

        const { token } = await createUser(
            "Service Owner",
            "owner@example.com"
        );

        await request(app)
            .post("/services")
            .set("Authorization", `Bearer ${token}`)
            .send(serviceData);

        const response = await request(app)
            .get("/me/services")
            .set("Authorization", `Bearer ${token}`);

        expect(response.status).toBe(200);
        expect(response.body.services).toHaveLength(1);
        expect(response.body.services[0].name).toBe("Home Cleaning");
    });

});


// Ownership tests
describe("Service ownership", () => {

    it("should prevent another user from editing a service", async () => {

        const owner = await createUser(
            "Service Owner",
            "owner@example.com"
        );

        const attacker = await createUser(
            "Other User",
            "other@example.com"
        );

        const created = await request(app)
            .post("/services")
            .set("Authorization", `Bearer ${owner.token}`)
            .send(serviceData);

        const serviceId = created.body.service._id;

        const response = await request(app)
            .patch(`/services/${serviceId}`)
            .set("Authorization", `Bearer ${attacker.token}`)
            .send({
                name: "Changed Service",
            });

        expect(response.status).toBe(403);

        expect(response.body.message).toBe(
            "You can only edit your own services"
        );
    });


    it("should prevent another user from deleting a service", async () => {

        const owner = await createUser(
            "Service Owner",
            "owner@example.com"
        );

        const attacker = await createUser(
            "Other User",
            "other@example.com"
        );

        const created = await request(app)
            .post("/services")
            .set("Authorization", `Bearer ${owner.token}`)
            .send(serviceData);

        const serviceId = created.body.service._id;

        const response = await request(app)
            .delete(`/services/${serviceId}`)
            .set("Authorization", `Bearer ${attacker.token}`);

        expect(response.status).toBe(403);

        expect(response.body.message).toBe(
            "You can only delete your own services"
        );
    });


    it("should allow the owner to delete their service", async () => {

        const { token } = await createUser(
            "Service Owner",
            "owner@example.com"
        );

        const created = await request(app)
            .post("/services")
            .set("Authorization", `Bearer ${token}`)
            .send(serviceData);

        const serviceId = created.body.service._id;

        const response = await request(app)
            .delete(`/services/${serviceId}`)
            .set("Authorization", `Bearer ${token}`);

        expect(response.status).toBe(200);
        expect(response.body.message).toBe("Service deleted successfully");
    });


    it("should reject an invalid service name during update", async () => {

        const { token } = await createUser(
            "Service Owner",
            "owner@example.com"
        );

        const created = await request(app)
            .post("/services")
            .set("Authorization", `Bearer ${token}`)
            .send(serviceData);

        const serviceId = created.body.service._id;

        const response = await request(app)
            .patch(`/services/${serviceId}`)
            .set("Authorization", `Bearer ${token}`)
            .send({
                name: "A"
            });

        expect(response.status).toBe(400);

        expect(response.body.message).toBe(
            "Name must be 2–100 characters"
        );
    });


});



describe("GET /services/:id", () => {

    it("should reject an invalid service ID", async () => {

        const response = await request(app)
            .get("/services/invalid-id");

        expect(response.status).toBe(400);

        expect(response.body.message).toBe(
            "Invalid service ID"
        );
    });


    it("should return 404 for a service that does not exist", async () => {

        const response = await request(app)
            .get("/services/507f1f77bcf86cd799439011");

        expect(response.status).toBe(404);

        expect(response.body.message).toBe(
            "Service not found"
        );
    });

});
