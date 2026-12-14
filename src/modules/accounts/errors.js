class HttpError extends Error {
    // Creates an HTTP error carrying a status code and a machine-readable code.
    constructor(statusCode, code, message) {
        super(message);
        this.name = "HttpError";
        this.statusCode = statusCode;
        this.code = code;
    }
}

module.exports = { HttpError };
