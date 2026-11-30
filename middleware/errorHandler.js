const multer = require("multer");
const logger = require("../utils/logger");

function errorHandler(err, req, res, next) {
    if (res.headersSent) {
        return next(err);
    }

    const requestId = req.requestId;

    // Multer errors
    if (err instanceof multer.MulterError) {
        const message =
            err.code === "LIMIT_FILE_SIZE"
                ? "Image must be 5 MB or smaller"
                : err.message;

        return res.status(400).json({
            message,
            requestId,
        });
    }

    // Invalid image
    if (
        err.message === "Only JPEG, PNG, and WebP images are allowed" ||
        err.message === "Only image files are allowed"
    ) {
        return res.status(400).json({
            message: err.message,
            requestId,
        });
    }

    // Mongoose validation
    if (err.name === "ValidationError") {
        return res.status(400).json({
            message: "Invalid request data",
            requestId,
        });
    }

    // Invalid MongoDB ID
    if (err.name === "CastError") {
        return res.status(400).json({
            message: "Invalid ID format",
            requestId,
        });
    }

    // Duplicate value
    if (err.code === 11000) {
        return res.status(409).json({
            message: "This value already exists",
            requestId,
        });
    }

    // Invalid JSON
    if (err.type === "entity.parse.failed") {
        return res.status(400).json({
            message: "Invalid JSON body",
            requestId,
        });
    }

    logger.error("Unhandled request error", {
        requestId,
        name: err.name,
        message: err.message,
        stack: process.env.NODE_ENV === "production"
            ? undefined
            : err.stack,
    });

    return res.status(500).json({
        message: "Internal server error",
        requestId,
    });
}

module.exports = errorHandler;