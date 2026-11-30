import { describe, it, expect } from "vitest";
import request from "supertest";
import app from "../app.js";
import User from "../models/user.js";
import bcrypt from "bcryptjs";


/*=======================================
    Register test
=======================================*/


describe("POST /register", () => {

    it("should register a new user", async () => {

        const response = await request(app)
            .post("/register")
            .send({
                name: "Test User",
                email: "test@example.com",
                password: "password123"
            });

        expect(response.status).toBe(201);
        expect(response.body.message).toBe("Registration successful");
        expect(response.body.user.email).toBe("test@example.com");

        // Check that the password is stored as a hash
        const user = await User.findOne({
            email: "test@example.com"
        }).select("+password");

        expect(user).not.toBeNull();

        const passwordMatches = await bcrypt.compare(
            "password123",
            user.password
        );

        expect(passwordMatches).toBe(true);
    }, 15000);


    it("should reject duplicate email", async () => {

        const userData = {
            name: "Test User",
            email: "test@example.com",
            password: "password123"
        };

        await request(app)
            .post("/register")
            .send(userData);

        const response = await request(app)
            .post("/register")
            .send({
                ...userData,
                name: "Another User"
            });

        expect(response.status).toBe(409);

    }, 15000);


    it("should reject invalid registration details", async () => {

        const response = await request(app)
            .post("/register")
            .send({
                name: "",
                email: "test@example.com",
                password: "123"
            });

        expect(response.status).toBe(400);

        const users = await User.countDocuments();

        expect(users).toBe(0);

    });


    it("should reject registration with missing information", async () => {

        const response = await request(app)
            .post("/register")
            .send({
                name: "",
                email: "",
                password: ""
            });

        expect(response.status).toBe(400);

        expect(response.body.message).toBe(
            "Name, email, and password (at least 8 characters) are required"
        );
    });


});


/*=======================================
    Login test
=======================================*/


describe("POST /login", () => {

    it("should login with correct credentials", async () => {

        const hashedPassword = await bcrypt.hash(
            "password123",
            10
        );

        await User.create({
            name: "Login User",
            email: "login@example.com",
            password: hashedPassword,
            isEmailVerified: true
        });

        const response = await request(app)
            .post("/login")
            .send({
                email: "login@example.com",
                password: "password123"
            });

        expect(response.status).toBe(200);
        expect(response.body.message).toBe("Login successful");
        expect(response.body.token).toBeTruthy();

    });


    it("should reject an incorrect password", async () => {

        const hashedPassword = await bcrypt.hash(
            "password123",
            10
        );

        await User.create({
            name: "Login User",
            email: "login@example.com",
            password: hashedPassword,
            isEmailVerified: true
        });

        const response = await request(app)
            .post("/login")
            .send({
                email: "login@example.com",
                password: "wrongpassword"
            });

        expect(response.status).toBe(401);

    });


    it("should reject an email that does not exist", async () => {

        const response = await request(app)
            .post("/login")
            .send({
                email: "unknown@example.com",
                password: "password123"
            });

        expect(response.status).toBe(401);

    });


    it("should reject login with missing credentials", async () => {

        const response = await request(app)
            .post("/login")
            .send({
                email: "login@example.com"
            });

        expect(response.status).toBe(400);

        expect(response.body.message).toBe(
            "Email and password are required"
        );
    });


});
