function log(level, message, metadata = {}) {
    const entry = {
        timestamp: new Date().toISOString(),
        level,
        message,
        ...metadata,
    };

    const output = JSON.stringify(entry);

    if (level === "error") {
        console.error(output);
    } else {
        console.log(output);
    }
}

module.exports = {
    info: (message, metadata) => log("info", message, metadata),
    warn: (message, metadata) => log("warn", message, metadata),
    error: (message, metadata) => log("error", message, metadata),
};