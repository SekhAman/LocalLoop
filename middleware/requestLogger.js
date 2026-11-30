const crypto = require("crypto");
const logger = require("../utils/logger");

function requestLogger(req, res, next) {
    const requestId = crypto.randomUUID();
    const start = process.hrtime.bigint();

    req.requestId = requestId;

    res.setHeader("X-Request-ID", requestId);

    res.on("finish", () => {
        const durationMs = Number(
            process.hrtime.bigint() - start
        ) / 1e6;

        logger.info("HTTP request", {
            requestId,
            method: req.method,
            path: req.path,
            statusCode: res.statusCode,
            durationMs: Number(durationMs.toFixed(2)),
        });
    });

    next();
}

module.exports = requestLogger;