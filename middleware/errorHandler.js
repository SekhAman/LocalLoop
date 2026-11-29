
const multer = require("multer");

function errorHandler(err, req, res, next) {
    if (res.headersSent) {
        return next(err);
    }

    console.error("Request error:", err);

    // Multer file upload errors
    if (err instanceof multer.MulterError) {
        const message =
            err.code === "LIMIT_FILE_SIZE"
                ? "Image must be 5 MB or smaller"
                : err.message;

        return res.status(400).json({ message });
    }

    // Invalid image type
    if (
        err.message === "Only JPEG, PNG, and WebP images are allowed" ||
        err.message === "Only image files are allowed"
    ) {
        return res.status(400).json({ message: err.message });
    }

    // Mongoose validation errors
    if (err.name === "ValidationError") {
        return res.status(400).json({
            message: "Invalid request data"
        });
    }

    // Invalid MongoDB ObjectId
    if (err.name === "CastError") {
        return res.status(400).json({
            message: "Invalid ID format"
        });
    }

    // Duplicate database value
    if (err.code === 11000) {
        return res.status(409).json({
            message: "This value already exists"
        });
    }

    // Invalid JSON request body
    if (err.type === "entity.parse.failed") {
        return res.status(400).json({
            message: "Invalid JSON body"
        });
    }

    // Unexpected errors
    return res.status(500).json({
        message: "Server error"
    });
}

module.exports = errorHandler;
