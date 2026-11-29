
import { describe, it, expect } from "vitest";
import request from "supertest";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";

import app from "../app.js";
import User from "../models/user.js";

// Helper: create a user and generate an authentication token
async function createUser() {
    const password = await bcrypt.hash("password123", 10);

    const user = await User.create({
        name: "Test User",
        email: "user@example.com",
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


// GET /me tests
describe("GET /me", () => {

    it("should reject requests without a token", async () => {

        const response = await request(app).get("/me");

        expect(response.status).toBe(401);
    });


    it("should return the logged-in user's profile", async () => {

        const { token } = await createUser();

        const response = await request(app)
            .get("/me")
            .set("Authorization", `Bearer ${token}`);

        expect(response.status).toBe(200);
        expect(response.body.user.email).toBe("user@example.com");
        expect(response.body.user.name).toBe("Test User");

        // Password must not be returned
        expect(response.body.user.password).toBeUndefined();
    });


it("should reject an invalid token", async () => {

    const response = await request(app)
        .get("/me")
        .set("Authorization", "Bearer invalid-token");

    expect(response.status).toBe(401);

    expect(response.body.message).toBe(
        "Invalid or expired token."
    );
});


});


// PATCH /me/change/username tests
describe("PATCH /me/change/username", () => {

    it("should update the username", async () => {

        const { token } = await createUser();

        const response = await request(app)
            .patch("/me/change/username")
            .set("Authorization", `Bearer ${token}`)
            .send({
                name: "New Username",
            });

        expect(response.status).toBe(200);
        expect(response.body.user.name).toBe("New Username");
    });


    it("should reject an invalid username", async () => {

        const { token } = await createUser();

        const response = await request(app)
            .patch("/me/change/username")
            .set("Authorization", `Bearer ${token}`)
            .send({
                name: "A",
            });

        expect(response.status).toBe(400);
    });


    it("should reject an already taken username", async () => {

        const { token } = await createUser();

        await User.create({
            name: "Existing User",
            email: "another@example.com",
            password: await bcrypt.hash("password123", 10),
        });

        const response = await request(app)
            .patch("/me/change/username")
            .set("Authorization", `Bearer ${token}`)
            .send({
                name: "Existing User",
            });

        expect(response.status).toBe(409);
    });


it("should reject a missing username", async () => {

    const { token } = await createUser();

    const response = await request(app)
        .patch("/me/change/username")
        .set("Authorization", `Bearer ${token}`)
        .send({
            name: ""
        });

    expect(response.status).toBe(400);

    expect(response.body.message).toBe(
        "Name must be between 2 and 80 characters"
    );
});


});



describe("PATCH /me/change/password", () => {

    it("should reject an incorrect current password", async () => {

        const { token } = await createUser();

        const response = await request(app)
            .patch("/me/change/password")
            .set("Authorization", `Bearer ${token}`)
            .send({
                currentPassword: "wrongpassword",
                newPassword: "newpassword123"
            });

        expect(response.status).toBe(401);

        expect(response.body.message).toBe(
            "Current password is incorrect"
        );
    });


    it("should reject a short new password", async () => {

        const { token } = await createUser();

        const response = await request(app)
            .patch("/me/change/password")
            .set("Authorization", `Bearer ${token}`)
            .send({
                currentPassword: "password123",
                newPassword: "123"
            });

        expect(response.status).toBe(400);

        expect(response.body.message).toBe(
            "Current password and a new password of at least 8 characters are required"
        );
    });

});
